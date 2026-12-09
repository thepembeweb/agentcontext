import { z } from "zod";
import { confluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { atlassianFingerprint, atlassianInstant } from "@agentcontext/contracts/atlassian-verification";

export const confluenceSourceSeal = z.object({
  projection: confluenceSourceProjection, id: z.string().min(1).max(200),
  sourceRevision: z.number().int().positive().safe(), configurationDigest: atlassianFingerprint,
  principalId: z.string().min(1).max(200), sessionId: z.string().min(1).max(200),
  iamRevision: atlassianInstant, authorityRevision: atlassianInstant, dependencyRevision: atlassianInstant,
  acquiredAt: atlassianInstant, batchDigest: atlassianFingerprint,
  itemDigests: z.array(atlassianFingerprint).max(8), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u)
}).strict();
