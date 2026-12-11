import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { atlassianOperationalBinding, atlassianOAuthProfile } from "./atlassian-onboarding";
import { atlassianConfluenceSelection, atlassianInstant } from "./atlassian-verification";
import { SourcePreviewItem } from "./knowledge-resources";

const id = SourcePreviewItem.shape.externalResourceId;
export const confluenceAcquisitionLimits = { batch: 8, inventory: 1000, idleMS: 15 * 60_000 } as const;
const revision = z.number().int().positive().safe();
export const confluenceSourceRequest = z.object({ sourceId: id, sourceRevision: revision, connectorId: id,
  deadline: atlassianInstant }).strict();
export const confluenceSourceProjection = z.object({
  binding: atlassianOperationalBinding.extend({ product: z.literal("confluence") }),
  profile: atlassianOAuthProfile, selection: atlassianConfluenceSelection,
  ownerId: id, credentialRevision: revision, issuedAt: TimestampDto, validUntil: atlassianInstant
}).strict();
export const confluenceSourceFailure = z.enum([
  "incomplete-inventory", "page-unavailable", "page-moved", "page-version-changed", "previous-page-unconfirmed"
]);
export type ConfluenceSourceFailure = z.infer<typeof confluenceSourceFailure>;
export const confluenceSourceBatch = z.object({
  acquisitionId: id, projection: confluenceSourceProjection,
  items: z.array(SourcePreviewItem).max(confluenceAcquisitionLimits.batch), failures: z.array(confluenceSourceFailure).max(5),
  priorSnapshotIds: z.array(id).max(confluenceAcquisitionLimits.inventory),
  remaining: z.number().int().nonnegative().max(confluenceAcquisitionLimits.inventory - 1)
}).strict();
export type ConfluenceSourceProjection = z.infer<typeof confluenceSourceProjection>;
export type ConfluenceSourceBatch = z.infer<typeof confluenceSourceBatch>;
