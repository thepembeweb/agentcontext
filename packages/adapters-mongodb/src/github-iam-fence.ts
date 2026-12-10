import { fail } from "./errors";
import { fingerprint } from "./fingerprint";
import type { Scope } from "./schema";
import type { TransactionContext } from "./transaction";

export const githubAcceptanceDatabase = /^ac_m69e_[a-z0-9_]{1,50}$/u;
export const githubIamFenceCollection = "github_iam_fences";
type FenceRow = { _id: string; fence: number };
const organisationFence = (organisationId: string) => fingerprint(["organisation",organisationId]);
const contentFence = ({ organisationId,workspaceId }: Scope) => fingerprint(["workspace-content",organisationId,workspaceId]);

export function githubAcceptanceFenceRecords(organisationId: string,workspaceIds: readonly string[]): FenceRow[] {
  return [organisationFence(organisationId),...workspaceIds.map(workspaceId => contentFence({ organisationId,workspaceId }))]
    .map(_id => ({ _id,fence: 1 }));
}

/** The lock serializes readers and writers. Its value never establishes an IAM revision. */
export async function fenceGitHubOrganisation(tx: TransactionContext,organisationId: string) {
  const result = await tx.collection<FenceRow>(githubIamFenceCollection)
    .updateOne({ _id: organisationFence(organisationId),fence: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { fence: 1 } });
  if (result.modifiedCount !== 1) fail("conflict");
}

/** This revision invalidates ordinary content work. It never stands in for canonical workspace authority. */
export async function gitHubWorkspaceContentRevision(tx: TransactionContext,scope: Scope) {
  if (!githubAcceptanceDatabase.test(tx.databaseName)) return undefined;
  const row = await tx.collection<FenceRow>(githubIamFenceCollection).findOne({ _id: contentFence(scope) });
  if (!row || !Number.isSafeInteger(row.fence) || row.fence < 1) fail("conflict");
  return row.fence;
}

export async function advanceGitHubWorkspaceContent(tx: TransactionContext,scope: Scope,expected: number) {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected >= Number.MAX_SAFE_INTEGER) fail("conflict");
  const result = await tx.collection<FenceRow>(githubIamFenceCollection)
    .updateOne({ _id: contentFence(scope),fence: expected },{ $inc: { fence: 1 } });
  if (result.modifiedCount !== 1) fail("conflict");
}
