import { DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, GetPublicAccessBlockCommand,
  HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { artifactIdPattern, artifactLimits, safeContent } from "@agentcontext/domain";
import { ArtifactDto } from "@agentcontext/contracts";
import type { ArtifactContentRead, ArtifactStorage, ContentIdentity, PublishArtifactContent } from "@agentcontext/ports";
import { z } from "zod";

const settings = z.object({
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u),
  readTimeoutMs: z.number().int().min(1).max(10_000).default(10_000),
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

// Take responsibility for the stream as soon as the headers arrive. Release every listener
// synchronously on settlement, including on a partial response that never emits end or close.
function readBody(body: Readable, ref: ContentIdentity, signal: AbortSignal): Promise<ArtifactContentRead> {
  return new Promise(resolve => {
    const parts: Buffer[] = [];
    let length = 0;
    function finish(result: ArtifactContentRead) {
      body.off("data", onData);
      body.off("end", onEnd);
      body.off("error", unavailable);
      body.off("close", unavailable);
      signal.removeEventListener("abort", unavailable);
      resolve(result);
    }
    function unavailable() { finish({ status: "unavailable" }); }
    function onData(chunk: unknown) {
      if (!(chunk instanceof Uint8Array) || (length += chunk.byteLength) > ref.size) {
        body.pause();
        finish({ status: "integrity" });
      } else parts.push(Buffer.from(chunk));
    }
    function onEnd() {
      const bytes = Buffer.concat(parts);
      if (length !== ref.size || digest(bytes) !== ref.digest) return finish({ status: "integrity" });
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (safeContent(JSON.parse(text), artifactLimits.contentBytes))
          return finish({ status: "available", text, current: () => true });
      } catch { /* Malformed provider content is an integrity failure. */ }
      finish({ status: "integrity" });
    }
    body.once("error", unavailable);
    body.once("close", unavailable);
    body.once("end", onEnd);
    signal.addEventListener("abort", unavailable, { once: true });
    body.on("data", onData);
  });
}

/** Only ArtifactService resolves readable version metadata. No direct object URLs leave this adapter. */
export class S3ArtifactStorage implements ArtifactStorage {
  private constructor(private readonly config: Settings, private readonly client: S3Client) {}

  static async open(raw: z.input<typeof settings>, client?: S3Client) {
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

  async read(identity: ContentIdentity, cancellation?: AbortSignal): Promise<ArtifactContentRead> {
    const ref = { ...identity };
    if (!valid(ref)) return { status: "integrity" };
    if (cancellation?.aborted) return { status: "unavailable" };
    const controller = new AbortController();
    let interrupt!: () => void;
    const stopped = new Promise<ArtifactContentRead>(resolve => {
      interrupt = () => { resolve({ status: "unavailable" }); controller.abort(); };
    });
    const timer = setTimeout(interrupt, this.config.readTimeoutMs);
    cancellation?.addEventListener("abort", interrupt, { once: true });
    try {
      // A transport can ignore abort before headers. Observe its eventual settlement and
      // dispose any late body in readObject, even after the caller has received its result.
      return await Promise.race([this.readObject(ref, controller.signal), stopped]);
    } catch { return { status: "unavailable" }; }
    finally {
      clearTimeout(timer);
      cancellation?.removeEventListener("abort", interrupt);
    }
  }

  private async readObject(ref: ContentIdentity, signal: AbortSignal): Promise<ArtifactContentRead> {
    const result = await this.client.send(new GetObjectCommand(this.object(ref)), { abortSignal: signal });
    const body = result.Body;
    if (!(body instanceof Readable)) {
      if (body && "cancel" in body) void body.cancel().catch(() => {});
      return { status: "unavailable" };
    }
    try {
      if (signal.aborted || body.destroyed) return { status: "unavailable" };
      if (!result.VersionId || result.VersionId === "null" || result.ContentType !== "application/json" ||
          result.ContentLength !== ref.size || result.ServerSideEncryption !== "AES256") return { status: "integrity" };
      return await readBody(body, ref, signal);
    } finally {
      // An HTTP stream may emit its abort error asynchronously during destruction.
      void finished(body, { cleanup: true, writable: false }).catch(() => {});
      body.destroy();
    }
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
