import { githubAgentReadId,githubReadVersion } from "@agentcontext/contracts/github-reads";
import { ActionIdentityDto,internalId } from "@agentcontext/credential-management";
import { z } from "zod";

export const githubToolReadRequest = ActionIdentityDto.extend({
  connectorId: internalId,tool: z.object({ id: z.string().refine(githubAgentReadId),version: z.literal(githubReadVersion) }).strict(),
  arguments: z.record(z.unknown())
});
export type GitHubToolReadRequest = z.input<typeof githubToolReadRequest>;
export interface GitHubOperationControl {
  deadline: number;
  cancellation?: AbortSignal;
}

export const githubRetrievalRequest = githubToolReadRequest.omit({ arguments: true,credentialRevision: true });
export const githubSourceRequest = z.object({ workspaceId: internalId,sourceId: internalId,connectorId: internalId }).strict();
export const githubInventoryRequest = githubSourceRequest.omit({ sourceId: true });
export const githubSnapshotRequest = githubSourceRequest.extend({ sourceRevision: z.number().int().positive().safe() });
