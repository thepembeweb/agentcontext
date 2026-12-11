import { atlassianManagementParams } from "@agentcontext/contracts";
import { atlassianCallbackContinuation } from "@agentcontext/contracts/atlassian-onboarding";

export type AtlassianReturn = { workspace: string; handle: string } | { invalid: true };

export function readAtlassianReturn(): AtlassianReturn | null {
  const prefix = "#atlassian-return?", hash = window.location.hash;
  if (hash !== "#atlassian-return-error" && !hash.startsWith(prefix)) return null;
  window.history.replaceState(window.history.state, "", window.location.pathname);
  if (!hash.startsWith(prefix)) return { invalid: true };
  const query = new URLSearchParams(hash.slice(prefix.length));
  const workspace = atlassianManagementParams.shape.id.safeParse(query.get("workspace"));
  const continuation = atlassianCallbackContinuation.safeParse({ handle: query.get("handle") });
  if ([...query].length !== 2 || !workspace.success || !continuation.success) return { invalid: true };
  return { workspace: workspace.data, handle: continuation.data.handle };
}
