import { createHmac, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { evaluateScopedPermission } from "@agentcontext/application";
import { fingerprint, IamState, KnowledgeRequest, type Attribution, type MongoInfrastructure, type TransactionContext } from "@agentcontext/adapters-mongodb";
import type { AtlassianOAuthProfile, AtlassianOperationalBinding } from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSelection } from "@agentcontext/contracts/atlassian-verification";
import { confluenceSourceProjection, type ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { type ConfluenceReadQuery } from "@agentcontext/contracts/confluence-reads";
import { sourceProviderResource, type KnowledgeSource } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";
import { AtlassianFailure } from "./transport";

const unavailable = (): never => { throw new AtlassianFailure("authority-denied"); };

export function confluenceSourceSigning(receiptKey: Uint8Array, configuration: string) {
  const seed = createHmac("sha256",receiptKey).update(fingerprint(["confluence-source-signing-v1",configuration])).digest();
  const prefix = Buffer.from("302e020100300506032b657004220420","hex");
  const key = createPrivateKey({ key: Buffer.concat([prefix,seed]),format: "der",type: "pkcs8" });
  return {
    verificationKey: createPublicKey(key).export({ format: "der",type: "spki" }).toString("base64url"),
    sign: (message: Uint8Array) => sign(null,message,key).toString("base64url")
  };
}

export function sourceQuery(projection: ConfluenceSourceProjection, source: KnowledgeSource): ConfluenceReadQuery {
  if (source.type !== "confluence" || source.connectorId !== projection.binding.id) return unavailable();
  const resource = sourceProviderResource(source,true);
  if (!resource || source.configuration.pageUrl) return unavailable();
  const { cloudId } = projection.binding, resources = [resource.providerResourceId], selection = projection.selection;
  if (resource.kind === "space") {
    return { cloudId,resources,operation: "confluence.pages.list",args: { spaceId: resource.providerResourceId } };
  }
  if (selection.kind === "spaces") return unavailable();
  if (resource.kind === "page") return { cloudId,resources,operation: "confluence.page.get",
    args: { pageId: resource.providerResourceId, scope: { spaceId: selection.spaceId,kind: "page" } } };
  return { cloudId,resources,operation: "confluence.page.descendants.list",
    args: { spaceId: selection.spaceId,rootId: resource.providerResourceId.slice("tree:".length) } };
}

export async function admitConfluenceSource(runtime: MongoInfrastructure, tx: TransactionContext, actor: Attribution, clock: Clock,
  input: { sourceId: string; connectorId: string; sourceRevision: number; deadline: number }) {
  const state = new IamState(tx,actor.organisationId);
  const { workspaceId,principalId,sessionId } = actor, now = clock.now();
  const workspace = await state.workspace(workspaceId), organisation = await state.organisation();
  const mode = await state.one("workspace_modes",{ workspaceId,status: "active",mode: "independent" });
  const account = await state.account({ id: principalId });
  const membership = await state.one("iam_memberships",{ workspaceId,userId: principalId,status: "active" });
  const session = await state.session({ id: sessionId,userId: principalId },now);
  const source = await state.one("source_bindings",{ workspaceId,id: input.sourceId,revision: input.sourceRevision });
  const saved = await state.one("source_binding_versions",{ workspaceId,id: input.sourceId,revision: input.sourceRevision });
  if (!workspace || workspace.type !== "knowledge" || workspace.status !== "active" || !organisation || !mode || !account ||
      !membership || !session || session.credentialVersion !== account.credential.credentialVersion || source?.value.type !== "confluence" ||
      source.value.connectorId !== input.connectorId || !saved || fingerprint(saved.value) !== fingerprint(source.value)) return unavailable();
  let validUntil = Math.min(input.deadline, Date.parse(session.expiresAt));
  const grants = (await state.bounded("iam_grants",{ workspaceId },256)).map(row => row.value);
  for (const action of ["knowledge:read","knowledge:update","connector:read"] as const) {
    const resource = action === "connector:read"
      ? { type: "connector" as const,id: input.connectorId,workspaceId }
      : { type: "knowledge-source" as const,id: input.sourceId,workspaceId };
    const result = evaluateScopedPermission({ workspace,organisation,user: account.user,membership,grants,now,action,resource });
    if (!result.decision.allowed) return unavailable();
    validUntil = Math.min(validUntil,result.validUntil ?? Infinity);
  }
  if (now.getTime() >= validUntil) return unavailable();
  return { source,request: new KnowledgeRequest(runtime,actor,clock,await state.revision(),mode.authorityRevision,mode.dependencyRevision,validUntil) };
}

export function projectConfluenceSource(value: {
  pin: AtlassianOperationalBinding; selection: AtlassianSelection; row: { data: { profile: AtlassianOAuthProfile; ownerId: string } };
  credential: { revision: number; createdAt: number }; deadline: number;
}, validUntil = value.deadline) {
  if (value.selection.product !== "confluence") return unavailable();
  return confluenceSourceProjection.parse({ binding: value.pin, profile: value.row.data.profile,
    selection: value.selection.selection,
    ownerId: value.row.data.ownerId, credentialRevision: value.credential.revision,
    issuedAt: new Date(value.credential.createdAt).toISOString(),validUntil: Math.min(value.deadline,validUntil) });
}
