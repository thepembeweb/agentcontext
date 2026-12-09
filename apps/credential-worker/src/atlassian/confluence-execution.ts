import { atlassianConfluenceEvidence, atlassianConfluenceReadResult, confluenceReadCapability, confluenceReadVersion,
  type AtlassianConfluenceRead } from "@agentcontext/contracts/confluence-reads";
import type { AtlassianOperationalBinding } from "@agentcontext/contracts/atlassian-onboarding";
import type { MongoInfrastructure, TransactionContext } from "@agentcontext/adapters-mongodb";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { atlassianExecutionRead, type JiraExecutionAuthority } from "./jira-execution";

export function confluenceExecutionRead(runtime: MongoInfrastructure, actor: Parameters<typeof atlassianExecutionRead>[1],
  clock: Clock, ids: IdGenerator, authority: JiraExecutionAuthority, request: AtlassianConfluenceRead, cancellation: AbortSignal,
  currentConnector: (tx: TransactionContext, binding: AtlassianOperationalBinding, result: boolean) => Promise<number>) {
  return atlassianExecutionRead(runtime, actor, clock, ids, authority, request, cancellation, currentConnector, {
    provider: "confluence", version: confluenceReadVersion, capability: confluenceReadCapability, resources: request.resources,
    resultSchema: atlassianConfluenceReadResult, evidenceSchema: atlassianConfluenceEvidence, evidenceResources: "resources"
  });
}
