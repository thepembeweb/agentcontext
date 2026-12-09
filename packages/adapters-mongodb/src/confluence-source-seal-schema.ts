import { z } from "zod";
import { confluenceAcquisitionLimits, confluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { atlassianFingerprint, atlassianInstant } from "@agentcontext/contracts/atlassian-verification";

const id = z.string().min(1).max(200);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);

export const confluenceSourceSeal = z.object({
  projection: confluenceSourceProjection, id: z.string().min(1).max(200),
  sourceRevision: z.number().int().positive().safe(), configurationDigest: atlassianFingerprint,
  principalId: z.string().min(1).max(200), sessionId: z.string().min(1).max(200),
  iamRevision: atlassianInstant, authorityRevision: atlassianInstant, dependencyRevision: atlassianInstant,
  acquiredAt: atlassianInstant, batchDigest: atlassianFingerprint,
  itemDigests: z.array(atlassianFingerprint).max(confluenceAcquisitionLimits.batch), signature
}).strict();

export const confluenceSourceCheckpoint = z.object({
  generation: id, sourceRevision: z.number().int().positive().safe(),
  context: atlassianFingerprint, inventory: atlassianFingerprint,
  total: z.number().int().positive().max(confluenceAcquisitionLimits.inventory),
  snapshotIds: z.array(id).min(1).max(confluenceAcquisitionLimits.inventory - 1),
  expiresAt: atlassianInstant, signature
}).strict();
