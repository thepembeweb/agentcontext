import { DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, GetPublicAccessBlockCommand,
  HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { artifactIdPattern, artifactLimits, safeContent } from "@agentcontext/domain";
import { ArtifactDto } from "@agentcontext/contracts";
import type { ArtifactContentRead, ArtifactStorage, ContentIdentity, PublishArtifactContent } from "@agentcontext/ports";
import { z } from "zod";

const settings = z.object({
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u),
  accountId: z.string().regex(/^\d{12}$/u),
  bucket: z.string().min(3).max(63).regex(/^[a-z0-9][a-z0-9-]+[a-z0-9]$/u),
  deployment: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  scope: ArtifactDto.pick({ organisationId: true, workspaceId: true, ownerId: true, generation: true })
}).strict();
type Settings = z.infer<typeof settings>;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function valid(ref: ContentIdentity) {
  return artifactIdPattern.test(ref.artifactId) && Number.isSafeInteger(ref.version) && ref.version >= 1 &&
    ref.version <= artifactLimits.versions && ref.storageRef === ref.artifactId + "/" + ref.version &&
    /^[a-f0-9]{64}$/u.test(ref.digest) && Number.isSafeInteger(ref.size) && ref.size > 0 && ref.size <= artifactLimits.contentBytes;
}

/** Only ArtifactService resolves readable version metadata. No direct object URLs leave this adapter. */
export class S3ArtifactStorage implements ArtifactStorage {
  private constructor(private readonly config: Settings, private readonly client: S3Client) {}

  static async open(raw: Settings, client?: S3Client) {
    const config = settings.parse(raw);
    const storage = new S3ArtifactStorage(config, client ?? new S3Client({ region: config.region, maxAttempts: 2,
      ignoreConfiguredEndpointUrls: true }));
    try {
      const result = await storage.client.send(new GetPublicAccessBlockCommand({
        Bucket: config.bucket, ExpectedBucketOwner: config.accountId
      }), { abortSignal: AbortSignal.timeout(10000) });
      const block = result.PublicAccessBlockConfiguration;
      if (!block?.BlockPublicAcls || !block.IgnorePublicAcls || !block.BlockPublicPolicy || !block.RestrictPublicBuckets)
        throw Error("Bucket public access block is incomplete");
      const versioning = await storage.client.send(new GetBucketVersioningCommand({ Bucket: config.bucket,
        ExpectedBucketOwner: config.accountId }),{ abortSignal: AbortSignal.timeout(10000) });
      if (versioning.Status !== "Enabled") throw Error("Artifact versioning required");
      return storage;
    } catch {
      storage.close();
      throw Error("Private artifact bucket unavailable");
    }
  }

  close() { this.client.destroy(); }

  private object(ref: ContentIdentity) {
    const s = this.config.scope;
    const namespace = digest(Buffer.from(JSON.stringify([s.organisationId,s.workspaceId,s.ownerId,s.generation])));
    return { Bucket: this.config.bucket, ExpectedBucketOwner: this.config.accountId,
      Key: [this.config.deployment, "artifacts", namespace, ref.storageRef, ref.digest].join("/") };
  }

  async prepare(identity: ContentIdentity, canonical: string): Promise<PublishArtifactContent> {
    const ref = { ...identity };
    if (!valid(ref) || canonical.length > artifactLimits.contentBytes) return () => "integrity";
    const bytes = Buffer.from(canonical, "utf8");
    if (bytes.length !== ref.size || digest(bytes) !== ref.digest) return () => "integrity";
    try { if (!safeContent(JSON.parse(canonical), artifactLimits.contentBytes)) return () => "integrity"; }
    catch { return () => "integrity"; }
    try {
      const put = await this.client.send(new PutObjectCommand({ ...this.object(ref), Body: bytes, ContentLength: ref.size,
        ContentType: "application/json", ServerSideEncryption: "AES256", IfNoneMatch: "*",
        ChecksumSHA256: Buffer.from(ref.digest, "hex").toString("base64") }), { abortSignal: AbortSignal.timeout(10000) });
      if (!put.VersionId || put.VersionId === "null") return () => "unavailable";
    } catch (error) {
      if (error instanceof Error && ["AccessDenied","InvalidAccessKeyId","SignatureDoesNotMatch"].includes(error.name))
        return () => "unavailable";
      // Includes 412 on replay and a lost acknowledgement after a successful PUT.
      const stored = await this.read(ref);
      if (stored.status !== "available") return () => stored.status;
    }
    return publish => publish() ? "committed" : "unavailable";
  }

  async read(identity: ContentIdentity): Promise<ArtifactContentRead> {
    const ref = { ...identity };
    if (!valid(ref)) return { status: "integrity" };
    try {
      const result = await this.client.send(new GetObjectCommand(this.object(ref)), { abortSignal: AbortSignal.timeout(10000) });
      if (!(result.Body instanceof Readable)) return { status: "unavailable" };
      const body = result.Body;
      try {
        if (!result.VersionId || result.VersionId === "null" || result.ContentType !== "application/json" || result.ContentLength !== ref.size ||
            result.ServerSideEncryption !== "AES256") return { status: "integrity" };
        const parts: Buffer[] = [];
        let length = 0;
        for await (const chunk of body) {
          if (!(chunk instanceof Uint8Array) || (length += chunk.length) > ref.size) return { status: "integrity" };
          parts.push(Buffer.from(chunk));
        }
        const bytes = Buffer.concat(parts);
        if (length !== ref.size || digest(bytes) !== ref.digest) return { status: "integrity" };
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (!safeContent(JSON.parse(text), artifactLimits.contentBytes)) return { status: "integrity" };
          return { status: "available", text, current: () => true };
        } catch { return { status: "integrity" }; }
      } finally { body.destroy(); }
    } catch { return { status: "unavailable" }; }
  }

  async currentObjectVersion(identity: ContentIdentity): Promise<string | null> {
    const ref = { ...identity };
    if (!valid(ref)) throw Error("Invalid artifact identity");
    try {
      const result = await this.client.send(new HeadObjectCommand(this.object(ref)),{ abortSignal: AbortSignal.timeout(10000) });
      if (!result.VersionId || result.VersionId === "null" || result.ContentLength !== ref.size ||
          result.ContentType !== "application/json") throw Error();
      return result.VersionId;
    } catch (error) {
      if (error instanceof Error && error.name === "NotFound") return null;
    }
    throw Error("Artifact object inspection unavailable");
  }
  async removeObjectVersion(identity: ContentIdentity, versionId: string) {
    const ref = { ...identity };
    if (!valid(ref) || !versionId || versionId.length > 1024 || versionId === "null") throw Error("Invalid artifact version");
    try {
      await this.client.send(new DeleteObjectCommand({ ...this.object(ref),VersionId: versionId }),{ abortSignal: AbortSignal.timeout(10000) });
    } catch { throw Error("Artifact version cleanup unavailable"); }
  }
}
