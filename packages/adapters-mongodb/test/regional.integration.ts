import { awsLambdaId, type AwsRegion, type ConnectorAccessMode } from "@agentcontext/domain";
import { expect,it } from "vitest";
import { decode,schemas,type CollectionName,type Reviewed } from "../src/schema";
import { repositories,testDatabase } from "./database";
import { actor,event,group,review,tenant,timestamp,workspace } from "./fixtures";

const capabilities = ["lambda:inventory","lambda:configuration"];
function resource(connectorId: string,region: AwsRegion,name: string) {
  return { connectorId,region,provider: "aws" as const,kind: "lambda-function" as const,
    providerResourceId: awsLambdaId("123456789012",region,name) };
}
const variants = ["valid","missing resource","wrong regional identity","missing capability","broader activation","stale revision",
  "split destination","uncovered region","unscoped regional binding","late audit collision"] as const;
type Variant = typeof variants[number];

async function regional(from: ConnectorAccessMode,variant: Variant) {
  const f = await testDatabase();
  const repo = await repositories(f.database,"regional");
  try {
    const to = from === "managed" ? "independent" : "managed";
    const sourceId = "aws-"+from, targetId = "aws-"+to;
    const sources = [resource(sourceId,"eu-west-1","billing"),resource(sourceId,"us-east-1","alerts")];
    const mappings = sources.map(source => ({ source,destination: { ...source,connectorId: targetId },capabilities: [...capabilities] }));
    if (variant === "split destination") mappings[1]!.destination.connectorId = "second-target";
    const stamp = (id: string) => ({ id,revision: 1 });
    const binding = { mode: from,connectorId: sourceId,resourceIds: sources.map(m => m.providerResourceId),
      requiredCapabilities: [...capabilities],regions: sources.map(m => m.region) };
    if (variant === "uncovered region") binding.regions.push("us-west-2");
    const { regions: _regions,...withoutRegions } = binding;
    const pinned = variant === "unscoped regional binding" ? withoutRegions : binding;
    const old = { id: "v1",agentProfileId: "agent",version: 1,archetype: { id: "workflow",version: 1 },skills: [],
      tools: ["lambda-list","lambda-config"].map(id => ({ tool: { id,version: 1 },connectorId: sourceId })),
      modelConfiguration: { providerId: "scripted",modelId: "composition-demo",maxOutputTokens: 128 },
      knowledgeScopes: [],policyReferences: [],executionLimits: { maxSteps: 12,maxToolInvocations: 4,maxDurationMs: 8000,maxRetries: 0 },
      createdAt: "2025-12-01T00:00:00.000Z",createdBy: "original-author",connectorBindings: [pinned] };
    const next: Reviewed["profileVersions"][number] = { ...old,id: "v2",version: 2,createdAt: timestamp,createdBy: actor.principalId,
      tools: old.tools.map(t => ({ ...t,connectorId: targetId })),connectorBindings: [{ ...pinned,mode: to,connectorId: targetId }] };
    const groupRow = { ...group,schemaVersion: 1,members: sources };
    // These rows represent the reviewed workspace projection, including the managed share.
    // The caller may have a wider physical AWS inventory.
    if (variant === "missing capability") mappings[1]!.capabilities.pop();
    const reviewInput: Reviewed = { ...structuredClone(review),connectors: [stamp(sourceId),stamp(targetId)],sources: [],
      profiles: [stamp("agent")],profileVersions: [next],plan: { ...review.plan,from,to,mappings,profiles: ["Regional agent"],sources: [],
        groups: [{ id: group.id,name: group.name,eligibleMembers: 2,mergedMembers: 0,mappedDestinations: mappings.map(m => m.destination) }] } };
    const add = (name: CollectionName,row: unknown) => f.db.collection(name).insertOne(decode(name,row));
    const connector = (id: string,mode: ConnectorAccessMode,status: string,resources: { member: typeof sources[number]; capabilities: string[] }[]) =>
      add("connector_activations",{ ...tenant,schemaVersion: 1,id,mode,status,originId: "aws-role-origin",revision: 1,resources });
    await add("workspace_modes",{ ...workspace,mode: from });
    await connector(sourceId,from,"active",mappings.map(m => ({ member: m.source,capabilities: m.capabilities })));
    const projection = mappings.filter(m => m.destination.connectorId === targetId).map(m => ({ member: m.destination,capabilities: m.capabilities }));
    if (variant === "missing resource") projection.pop();
    if (variant === "wrong regional identity") projection[1]!.member = resource(targetId,"us-west-2","alerts");
    if (variant === "broader activation") projection.push({ member: resource(targetId,"us-west-2","unreviewed"),capabilities });
    await connector(targetId,to,"staged",projection);
    if (variant === "split destination") {
      reviewInput.connectors.push(stamp("second-target"));
      await connector("second-target",to,"staged",[{ member: mappings[1]!.destination,capabilities }]);
    }
    await add("connector_shares",{ ...tenant,schemaVersion: 1,id: "share",revision: 1,connectorId: "aws-managed",
      status: from === "managed" ? "active" : "staged" });
    await add("resource_groups",groupRow);
    await add("resource_group_versions",groupRow);
    await add("profile_bindings",{ ...tenant,schemaVersion: 1,id: "agent",revision: 1,value: { ...tenant,id: "agent",name: "Regional agent",
      description: "",status: "active",currentVersionId: old.id,createdBy: old.createdBy,createdAt: old.createdAt,updatedAt: old.createdAt } });
    await add("profile_versions",{ ...tenant,schemaVersion: 1,value: old });
    const digest = await repo.migrations.recordReview(actor,reviewInput,"assess");
    if (variant === "stale revision") await f.db.collection("connector_activations").updateOne({ ...tenant,id: targetId },{ $inc: { revision: 1 } });
    if (variant === "late audit collision") await repo.audit.append(event("regional-2"));
    const snapshot = () => Promise.all(Object.keys(schemas).map(name => f.db.collection(name).find(tenant).sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    const confirm = repo.migrations.confirm(actor,reviewInput.plan.id,digest,"confirm");
    const ok = variant === "valid";
    if (ok) expect((await confirm).status).toBe("completed");
    else {
      await expect(confirm).rejects.toMatchObject({ code: variant === "late audit collision" ? "duplicate" : "conflict" });
      expect(await snapshot()).toEqual(before);
    }
    const n = Number(ok),activeId = ok ? targetId : sourceId;
    const active = await f.db.collection("connector_activations").find({ ...tenant,status: "active" }).toArray();
    expect(active.map(r => r.id)).toEqual([activeId]);
    if (ok) expect(active[0]?.resources).toEqual(projection);
    const shareActive = (ok ? to : from) === "managed";
    expect(await f.db.collection("connector_shares").countDocuments({ ...tenant,status: "active" })).toBe(Number(shareActive));
    expect(await f.db.collection("connector_shares").findOne(tenant)).toMatchObject({ revision: 1+n,
      status: ok ? (shareActive ? "active" : "revoked") : (shareActive ? "active" : "staged") });
    expect(await f.db.collection("workspace_modes").findOne(tenant)).toMatchObject({ revision: 1+n,dependencyRevision: 1+n,mode: ok ? to : from });
    for (const [name,total] of Object.entries({ workspace_modes: 1,connector_activations: variant === "split destination" ? 3 : 2,
      connector_shares: 1,profile_bindings: 1,profile_versions: 1+n,resource_groups: 1,resource_group_versions: 1+n,
      source_bindings: 0,source_binding_versions: 0,migration_reviews: 1,operation_receipts: n })) {
      expect(await f.db.collection(name).countDocuments(tenant),name).toBe(total);
    }
    expect(await f.db.collection("audit_events").countDocuments({ ...tenant,action: "connector-migration:commit",outcome: "success" })).toBe(n);
    expect(await f.db.collection("profile_bindings").findOne(tenant)).toMatchObject({ revision: 1+n,value: { currentVersionId: ok ? "v2" : "v1" } });
    expect((await f.db.collection("profile_versions").findOne({ ...tenant,"value.id": "v1" }))?.value).toEqual(old);
    if (ok) expect((await f.db.collection("profile_versions").findOne({ ...tenant,"value.id": "v2" }))?.value).toEqual(next);
  } finally { await repo.close(); await f.close(); }
}
it.each(variants)("002: managed to independent, %s",variant => regional("managed",variant));
it("002-H/I: independent to managed preserves both regional resources and original profile attribution",() => regional("independent","valid"));
