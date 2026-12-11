import { SourceSnapshotDto } from "@agentcontext/contracts";
import { githubConnection,githubId } from "@agentcontext/contracts/github-setup";
import { githubObjectId,githubReadRef,githubSnapshotLimits } from "@agentcontext/contracts/github-reads";
import { z } from "zod";

const id = SourceSnapshotDto.shape.sourceId;
const revision = z.number().int().positive().safe();
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const githubSourceSeal = z.object({
  id: hash,principalId: id,sessionId: id,sourceRevision: revision,configurationDigest: hash,
  iamRevision: revision,authorityRevision: revision,dependencyRevision: revision,
  scopeDigest: hash,connectorId: id,repositoryId: githubId,ownerId: githubId,commitSha: githubObjectId,
  origin: z.object({ connection: githubConnection,credentialId: hash,versionId: hash,credentialRevision: revision,
    requestedRef: githubReadRef }).strict().optional(),
  batchDigest: hash,itemDigests: z.array(hash).max(githubSnapshotLimits.files),
  acquiredAt: z.number().int().nonnegative().safe(),validUntil: z.number().int().positive().safe(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u)
}).strict();
