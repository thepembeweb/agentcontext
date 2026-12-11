import { githubAgentReadId,githubReadVersion } from "@agentcontext/contracts/github-reads";
import { ActionIdentityDto,internalId } from "@agentcontext/credential-management";
import { z } from "zod";

export const githubToolReadRequest = ActionIdentityDto.extend({
  connectorId: internalId,tool: z.object({ id: z.string().refine(githubAgentReadId),version: z.literal(githubReadVersion) }).strict(),
  arguments: z.record(z.string(), z.unknown())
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

export const githubIsolationCheck = z.discriminatedUnion("kind",[
  z.object({ kind:z.literal("challenge") }).strict(),
  z.object({ kind:z.literal("execute"),input:githubToolReadRequest }).strict(),
  z.object({ kind:z.literal("snapshot"),input:githubSnapshotRequest }).strict()
]);
export const githubIsolationChallenge = z.object({
  bootNonce:z.string().regex(/^[a-f0-9]{64}$/u),
  execute:githubToolReadRequest,snapshot:githubSnapshotRequest
}).strict();
export const githubIsolationDenials = z.object({
  wrongConnector:z.literal("denied"),wrongRepository:z.literal("denied"),
  wrongAttempt:z.literal("denied"),wrongSourceRevision:z.literal("denied")
}).strict();
export const githubIsolationConfirmation = z.object({
  bootNonce:githubIsolationChallenge.shape.bootNonce,
  authenticated:githubIsolationDenials,digest:githubIsolationChallenge.shape.bootNonce
}).strict();
export type GitHubIsolationCheck = z.output<typeof githubIsolationCheck>;
