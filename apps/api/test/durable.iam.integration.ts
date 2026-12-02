import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import { evaluateScopedPermission } from "@agentcontext/application";
import type { Organisation,Permission,ResourceGrant,Session,User,Workspace,WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord } from "@agentcontext/ports";
import { IamState,IamPlatform,MongoInfrastructure,WriteBoundary,MongoResourceGroups } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor,clock,event,group,original,destination,review } from "../../../packages/adapters-mongodb/test/fixtures";
import { firstOwner } from "../src/iam-operator";
import { openDurableIam } from "../src/durable-iam";
import type { PermissionPin } from "../src/current-iam";
import { CryptoSessionTokenProvider,ScryptPasswordHasher } from "../src/security";
import { credentials,email,iamConformance,login,password } from "./iam-conformance";

const org = actor.organisationId;
const options = { organisationId: org,origin: "https://iam.example.test",clock };
const ids = { next: (p: string) => p === "user" ? actor.principalId : p+"-"+randomUUID() };
const bootstrap = (r: MongoInfrastructure) => firstOwner(r,org,email,"Operator",password,clock,ids,new ScryptPasswordHasher());
async function fixture() {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const config = testSettings(f.database), host = await openDurableIam(config,options);
    return { ...f,host,config,app: host.app,close: async () => { await host.close(); await f.close(); } };
  } catch (e) { await f.close(); throw e; }
}
async function counts(f: Awaited<ReturnType<typeof testDatabase>>,expected: Record<string,number>) {
  for (const [name,total] of Object.entries(expected)) expect(await f.db.collection(name).countDocuments({}),name).toBe(total);
}
function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release,wait };
}
async function identity(f: Awaited<ReturnType<typeof fixture>>,cookie: string,workspaceId: string) {
  const secretHash = await new CryptoSessionTokenProvider().hash(cookie.slice(cookie.indexOf("=")+1));
  const session = await f.db.collection("iam_sessions").findOne({ organisationId: org,secretHash });
  return { organisationId: org,workspaceId,principalId: String(session!.userId),sessionId: String(session!.id) };
}
it("serialises concurrent operator bootstrap and recovers one outcome",async () => {
  const f = await testDatabase(), other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    expect((await Promise.all([bootstrap(f.runtime),bootstrap(other)])).sort()).toEqual(["already-committed","created"]);
    await counts(f,{ iam_organisations: 1,iam_accounts: 1,iam_credentials: 1,iam_receipts: 1,iam_changes: 1,audit_events: 1,iam_sessions: 0 });
    expect(await bootstrap(other)).toBe("already-committed");
  } finally { await other.close(); await f.close(); }
},30000);

it("runs shared IAM conformance and retains scoped revocation/restoration and exact effects",async () => {
  const f = await fixture();
  try {
    const result = await iamConformance(f.app);
    await counts(f,{ iam_organisations: 1,iam_accounts: 2,iam_credentials: 2,iam_sessions: 4,iam_workspaces: 1,
      workspace_modes: 1,iam_memberships: 2,iam_grants: 0,iam_receipts: 1,iam_changes: 7 });
    const events = await f.db.collection("iam_changes").find({ principalId: result.user }).sort({ revision: 1 }).toArray();
    expect(events.map(e => e.operation)).toEqual(["membership:add","password:change","membership:remove","membership:add","password:reset"]);
    expect(await f.db.collection("iam_credentials").findOne({ userId: result.user })).toMatchObject({ credentialVersion: 3 });
    const all = await f.db.collection("audit_events").find({}).toArray();
    expect(all.filter(e => e.action === "password:reset" && e.outcome === "success")).toHaveLength(1);
    expect(all.filter(e => e.action === "permission:deny" && e.outcome === "denied" && e.metadata.permission === "organisation:user:manage")).toHaveLength(1);
    expect(JSON.stringify(all)).not.toContain("scrypt$");
  } finally { await f.close(); }
},30000);

it("matches the memory repository for session, role, grant, ancestor and workspace scope",async () => {
  const f = await fixture();
  try {
    const headers = await login(f.app);
    const ws = (await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,
      payload: { name: "Parity",description: "",type: "knowledge" } })).json().data.id;
    const actor = await identity(f,headers.cookie,ws);
    const base = await f.runtime.transaction("read-parity-fixture",async tx => {
      const s = new IamState(tx,org);
      return { organisation: (await s.organisation())!,workspace: (await s.workspace(ws))!,account: (await s.account({ id: actor.principalId }))!,
        session: (await s.session({ id: actor.sessionId },clock.now()))!,
        membership: (await new IamPlatform(s).memberships.findByWorkspaceAndUser(ws,actor.principalId))! };
    });
    class Memory extends InMemoryPlatformStore {
      install(organisation: Organisation,workspace: Workspace,account: AccountRecord,session: Session,member: WorkspaceMembership,grants: ResourceGrant[]) {
        this.state.organisations.set(organisation.id,organisation);
        this.state.workspaces.set(ws,workspace);
        this.state.accounts.set(account.user.id,account);
        this.state.sessions.set(session.id,session);
        this.state.memberships.set(member.id,member);
        for (const grant of grants) this.state.grants.set(grant.id,grant);
      }
    }
    const grant = (id: string,effect: ResourceGrant["effect"],type: ResourceGrant["resourceType"] = "knowledge-document"): ResourceGrant => ({
      id,workspaceId: ws,resourceType: type,resourceId: type === "knowledge-document" ? "doc" : "parent",subjectType: "user",
      subjectId: actor.principalId,actions: ["knowledge:update"],effect,expiresAt: null,createdBy: actor.principalId,createdAt: clock.now().toISOString() });
    const doc: PermissionPin["scope"] = { resource: { id: "doc",workspaceId: ws,type: "knowledge-document" },
      parentResource: { id: "parent",workspaceId: ws,type: "knowledge-collection" } };
    type Case = { label: string; expected: boolean; role?: WorkspaceMembership["role"]; removed?: boolean; orgRole?: User["organisationRole"];
      grants?: ResourceGrant[]; scope?: PermissionPin["scope"]; action?: Permission; disabled?: boolean; expired?: boolean; archived?: boolean };
    const cases: Case[] = [
      { label: "workspace owner",role: "owner",expected: true },{ label: "editor",role: "editor",expected: true },
      { label: "viewer",expected: false },
      { label: "organisation owner outside workspace",orgRole: "organisation-owner",removed: true,expected: false },
      { label: "non-member with allow",removed: true,grants: [grant("allow","allow")],expected: false },
      { label: "explicit allow",grants: [grant("allow","allow")],expected: true },
      { label: "deny precedes allow",grants: [grant("allow","allow"),grant("deny","deny")],expected: false },
      { label: "restrictive ancestor",role: "editor",grants: [grant("deny","deny","knowledge-collection")],expected: false },
      { label: "wrong workspace",role: "owner",scope: { ...doc,resource: { ...doc.resource!,workspaceId: "foreign" } },expected: false },
      { label: "archived workspace mutation",role: "owner",archived: true,expected: false },
      { label: "disabled owner",role: "owner",disabled: true,expected: false },
      { label: "expired session",role: "owner",expired: true,expected: false }
    ];
    for (const c of cases) {
      const user: User = { ...base.account.user,status: c.disabled ? "disabled" : "active",organisationRole: c.orgRole ?? "organisation-member" };
      const member: WorkspaceMembership = { ...base.membership,role: c.role ?? "viewer",status: c.removed ? "removed" : "active" };
      const workspace: Workspace = { ...base.workspace,status: c.archived ? "archived" : "active" };
      const grants = c.grants ?? [],scope = c.scope ?? doc,action = c.action ?? "knowledge:update";
      const time = c.expired ? new Date(base.session.expiresAt) : clock.now();
      const memory = new Memory();
      memory.install(base.organisation,workspace,{ ...base.account,user },base.session,member,grants);
      const context = memory.workspaceAuthority(org,ws,user.id)!;
      const active = await memory.sessions.findActiveBySecretHash(base.session.secretHash,time);
      expect(!!active && evaluateScopedPermission({ ...context,...scope,action,now: time }).decision.allowed,c.label).toBe(c.expected);
      await f.runtime.transaction("install-parity-case",async tx => {
        const s = new IamState(tx,org);
        await tx.collection("iam_accounts").updateOne({ organisationId: org,id: user.id },{ $set: { status: user.status,organisationRole: user.organisationRole } });
        await tx.collection("iam_memberships").updateOne({ organisationId: org,id: member.id },{ $set: { role: member.role,status: member.status } });
        await tx.collection("workspace_modes").updateOne({ organisationId: org,workspaceId: ws },{ $set: { status: workspace.status } });
        for (const id of ["allow","deny"]) await tx.collection("iam_grants").deleteOne({ organisationId: org,workspaceId: ws,id });
        for (const value of grants) await s.insert("iam_grants",{ organisationId: org,workspaceId: ws,id: value.id,schemaVersion: 1,value });
      });
      const host = c.expired ? await openDurableIam(f.config,{ ...options,clock: { now: () => time } }) : f.host;
      try {
        const result = host.current.disclose(actor,action,async () => ({ scope,value: true }));
        if (c.expected) expect((await result).value,c.label).toBe(true);
        else await expect(result,c.label).rejects.toThrow("not_found");
      } finally { if (host !== f.host) await host.close(); }
    }
  } finally { await f.close(); }
},30000);

it("recovers provisioning without reissuing a secret and protects held group writes after logout",async () => {
  const f = await fixture(), other = await openDurableIam(f.config,options);
  try {
    const headers = await login(f.app);
    const ws = (await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,payload: { name: "A",description: "",type: "agent" } })).json().data.id;
    const request = { method: "POST" as const,url: "/api/v1/workspaces/"+ws+"/members",headers: { ...headers,"idempotency-key": "provision-1" },
      payload: { email: "peer@example.test",role: "viewer" } };
    const created = await f.app.inject(request), replay = await other.app.inject(request);
    expect(created.statusCode,created.body).toBe(201);
    expect(replay.statusCode,replay.body).toBe(201);
    expect(replay.json().data.temporaryPassword).toBeUndefined();
    expect(replay.json().data.user.id).toBe(created.json().data.user.id);
    expect(await f.db.collection("audit_events").countDocuments({ action: "user:provision" })).toBe(1);
    const attribution = await identity(f,headers.cookie,ws);
    await f.runtime.transaction("stage-managed-member",async tx => {
      const state = new IamState(tx,org);
      await state.insert("connector_activations",{ organisationId: org,workspaceId: ws,schemaVersion: 1,id: original.connectorId,
        mode: "managed",status: "active",revision: 1,originId: "installation",resources: [{ member: original,capabilities: ["read"] }] });
      await state.insert("connector_shares",{ organisationId: org,workspaceId: ws,schemaVersion: 1,id: "share",connectorId: original.connectorId,
        status: "active",revision: 1 });
    });
    const candidate = { ...group,id: "durable-group",workspaceId: ws,createdBy: attribution.principalId,members: [original] };
    const audit = { ...event(randomUUID(),candidate),workspaceId: ws,resourceId: ws,actorId: attribution.principalId };
    expect(await f.host.groups.save(attribution,candidate,audit)).toBe(true);
    const hold = latch(),ready = latch();
    const held = new MongoResourceGroups(new WriteBoundary(f.runtime,clock,{ async evaluate(...args) {
      const proof = await f.host.authority.evaluate(...args);
      ready.release(); await hold.wait;
      return proof;
    } }));
    const proposed = { ...candidate,revision: 2,name: "held" };
    const write = held.save(attribution,proposed,{ ...audit,id: randomUUID(),action: "resource-group:edit",metadata: { ...audit.metadata,connectorAccessRevision: 2 } });
    await ready.wait;
    try {
      expect((await other.app.inject({ method: "POST",url: apiContract.logout.path,headers,payload: {} })).statusCode).toBe(204);
    } finally { hold.release(); }
    expect(await write).toBe(false);
    expect((await f.app.inject({ method: "GET",url: apiContract.currentUser.path,headers })).statusCode).toBe(401);
    expect(await f.db.collection("resource_group_versions").countDocuments({})).toBe(1);
  } finally { await other.close(); await f.close(); }
},30000);

it("fences obsolete password verification and counts alternating process-pool attempts",async () => {
  const f = await fixture(), ready = latch(), resume = latch();
  class Held extends ScryptPasswordHasher {
    override async verify(secret: string,encoded: string) {
      const matches = await super.verify(secret,encoded);
      ready.release(); await resume.wait; return matches;
    }
  }
  const other = await openDurableIam(f.config,{ ...options,hasher: new Held() });
  try {
    const owner = await login(f.app);
    const pending = other.app.inject({ method: "POST",url: apiContract.login.path,payload: { email,password } }).then(r => r.statusCode);
    await ready.wait;
    try {
      const rotation = await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: owner,payload: { currentPassword: password,newPassword: "New-synthetic-password" } });
      expect(rotation.statusCode,rotation.body).toBe(200);
    } finally { resume.release(); }
    expect(await pending).toBe(401);
    expect(await f.db.collection("iam_sessions").countDocuments({})).toBe(2);
    const attempts = await Promise.all(Array.from({ length: 8 },(_,i) => (i%2 ? other.app : f.app).inject({
      method: "POST",url: apiContract.login.path,remoteAddress: "127.0.0."+String(10+i),payload: { email: "unknown@example.test",password }
    }).then(r => r.statusCode)));
    expect(attempts.filter(code => code === 401)).toHaveLength(5);
    expect(attempts.filter(code => code === 429)).toHaveLength(3);
  } finally { resume.release(); await other.close(); await f.close(); }
},30000);

it("rechecks connector migration resources, policy and session for confirmation and recovery",async () => {
  const f = await fixture();
  try {
    const headers = await login(f.app);
    const ws = (await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,payload: { name: "K",description: "",type: "knowledge" } })).json().data.id;
    const a = await identity(f,headers.cookie,ws);
    await f.runtime.transaction("stage-tested-producer",async tx => {
      const state = new IamState(tx,org);
      for (const [member,status,mode] of [[original,"active","managed"],[destination,"staged","independent"]] as const) {
        await state.insert("connector_activations",{ organisationId: org,workspaceId: ws,schemaVersion: 1,id: member.connectorId,mode,
          status,revision: 1,originId: "installation",resources: [{ member,capabilities: ["read"] }] });
      }
      await state.insert("connector_shares",{ organisationId: org,workspaceId: ws,schemaVersion: 1,id: "share",connectorId: original.connectorId,status: "active",revision: 1 });
    });
    const mode = await f.db.collection("workspace_modes").findOne({ workspaceId: ws });
    const prepared = { ...structuredClone(review),...a,groups: [],sources: [],authorityRevision: Number(mode!.authorityRevision),
      plan: { ...structuredClone(review.plan),workspaceId: ws,groups: [],sources: [] } };
    const hash = await f.host.migrations.recordReview(a,prepared,"review");
    for (const field of ["organisationId","workspaceId","principalId","sessionId"] as const) {
      await expect(f.host.migrations.confirm({ ...a,[field]: "foreign" },prepared.plan.id,hash,"foreign")).rejects.toThrow();
    }
    const grantUrl = "/api/v1/workspaces/"+ws+"/resource-grants";
    const denied = await f.app.inject({ method: "POST",url: grantUrl,headers,payload: { resourceType: "connector",resourceId: original.connectorId,
      subjectType: "user",subjectId: a.principalId,actions: ["connector:update"],effect: "deny",expiresAt: null } });
    expect(denied.statusCode,denied.body).toBe(201);
    await expect(f.host.migrations.confirm(a,prepared.plan.id,hash,"denied")).rejects.toThrow();
    expect((await f.app.inject({ method: "DELETE",url: grantUrl+"/"+denied.json().data.id,headers })).statusCode).toBe(204);
    await expect(f.host.migrations.confirm(a,prepared.plan.id,hash,"stale")).rejects.toThrow();
    const fresh = { ...prepared,plan: { ...prepared.plan,id: "reassessed" },authorityRevision: Number((await f.db.collection("workspace_modes").findOne({ workspaceId: ws }))!.authorityRevision) };
    const digest = await f.host.migrations.recordReview(a,fresh,"reassess");
    const terminal = await f.host.migrations.confirm(a,fresh.plan.id,digest,"confirm");
    expect(await f.host.migrations.recover(a,fresh.plan.id)).toEqual(terminal);
    await expect(f.host.migrations.recover({ ...a,sessionId: "foreign" },fresh.plan.id)).rejects.toThrow();
    const policy = await f.app.inject({ method: "PATCH",url: "/api/v1/organisation/connector-policy",headers,
      payload: { expectedAllowIndependentConnectors: true,allowIndependentConnectors: false } });
    expect(policy.statusCode,policy.body).toBe(200);
    await expect(f.host.migrations.recover(a,fresh.plan.id)).rejects.toThrow();
    await counts(f,{ operation_receipts: 1,migration_reviews: 2 });
  } finally { await f.close(); }
},30000);

it("distinguishes restrictive ancestry, scoped grant loss, unrelated changes, expiry and member restoration",async () => {
  const f = await fixture();
  try {
    const { headers,ws,user: peer,membership } = await iamConformance(f.app);
    const a = await identity(f,headers.cookie,ws);
    const scope = { resource: { type: "knowledge-document" as const,id: "doc",workspaceId: ws },
      parentResource: { type: "knowledge-collection" as const,id: "collection",workspaceId: ws } };
    const disclose = () => f.host.current.disclose(a,"knowledge:read",async () => ({ scope,value: "entitled" }));
    const pin = (await disclose()).pin;
    const members = "/api/v1/workspaces/"+ws+"/members";
    expect((await f.app.inject({ method: "DELETE",url: members+"/"+membership,headers })).statusCode).toBe(204);
    expect(await f.host.current.changesSince(pin)).toEqual([]);
    expect((await disclose()).value).toBe("entitled");
    const member = await f.app.inject({ method: "POST",url: members,headers,payload: { email: "member@example.test",role: "viewer" } });
    expect(member.json().data.user.id).toBe(peer);
    expect(await f.host.current.changesSince(pin)).toEqual([]);
    const active = await f.db.collection("iam_memberships").findOne({ workspaceId: ws,userId: a.principalId });
    // The small synthetic knowledge hierarchy is the downstream owner's input. The mutation uses the durable grant port.
    const grant = { workspaceId: ws,id: "deny-collection",resourceType: "knowledge-collection" as const,resourceId: "collection",
      subjectType: "user" as const,subjectId: a.principalId,actions: ["knowledge:read" as const],effect: "deny" as const,
      createdBy: a.principalId,createdAt: clock.now().toISOString(),expiresAt: null };
    const audit = { ...event("add-deny"),organisationId: org,workspaceId: ws,actorId: a.principalId,action: "resource-grant:add",
      resourceId: grant.id,resourceType: "resource-grant",metadata: {} };
    await f.runtime.transaction("test-grant",async tx => {
      const state = new IamState(tx,org);
      expect(await new IamPlatform(state).addGrant(grant,audit,await state.revision())).toBe("created");
    });
    await expect(disclose()).rejects.toThrow("not_found");
    const remove = await f.app.inject({ method: "DELETE",url: "/api/v1/workspaces/"+ws+"/resource-grants/"+grant.id,headers });
    expect(remove.statusCode,remove.body).toBe(204);
    expect((await disclose()).value).toBe("entitled");
    expect((await f.host.current.changesSince(pin)).map(c => [c.operation,c.grantEffect])).toEqual([
      ["resource-grant:add","deny"],["resource-grant:remove","deny"] ]);
    expect(active?.role).toBe("owner");
    const late = await openDurableIam(f.config,{ ...options,clock: { now: () => new Date(clock.now().getTime()+8*3600000) } });
    try {
      expect((await late.app.inject({ method: "GET",url: apiContract.currentUser.path,headers })).statusCode).toBe(401);
      expect(await late.authority.evaluate(a,"group-write","candidate",{ ...group,id: "candidate",workspaceId: ws,members: [] })).toBeNull();
    } finally { await late.close(); }
  } finally { await f.close(); }
},30000);

it.each(["reset","disable","rotate","remove-and-restore"] as const)("cannot publish a held resource-group write after %s",async operation => {
  const f = await fixture(), other = await openDurableIam(f.config,options);
  try {
    const owner = await login(f.app);
    const ws = (await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers: owner,payload: { name: "W",description: "",type: "agent" } })).json().data.id;
    const row = (await f.app.inject({ method: "POST",url: "/api/v1/workspaces/"+ws+"/members",headers: owner,payload: { email: "writer@example.test",role: "owner" } })).json().data;
    const temp = await login(f.app,row.user.email,row.temporaryPassword);
    const changed = await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temp,payload: { currentPassword: row.temporaryPassword,newPassword: "Writer-synthetic-password" } });
    const writer = credentials(changed),a = await identity(f,writer.cookie,ws);
    const pin = (await f.host.current.disclose(a,"agent:read",async () => ({
      scope: { resource: { workspaceId: ws,type: "agent",id: "downstream-agent" } },value: true }))).pin;
    const candidate = { ...group,workspaceId: ws,createdBy: a.principalId,members: [] };
    const ready = latch(), resume = latch();
    const held = new MongoResourceGroups(new WriteBoundary(f.runtime,clock,{ async evaluate(...args) {
      const proof = await f.host.authority.evaluate(...args);
      ready.release(); await resume.wait; return proof;
    } }));
    const write = held.save(a,candidate,{ ...event("held",candidate),workspaceId: ws,resourceId: ws,actorId: a.principalId });
    await ready.wait;
    try {
      if (operation === "remove-and-restore") {
        const members = "/api/v1/workspaces/"+ws+"/members";
        expect((await other.app.inject({ method: "DELETE",url: members+"/"+row.membership.id,headers: owner })).statusCode).toBe(204);
        expect((await other.app.inject({ method: "POST",url: members,headers: owner,payload: { email: row.user.email,role: "owner" } })).statusCode).toBe(201);
        expect((await other.current.changesSince(pin)).map(c => c.operation)).toEqual(["membership:remove","membership:add"]);
        expect(await other.authority.evaluate(a,"group-write",candidate.id,candidate)).not.toBeNull();
      } else {
      const result = operation === "reset" ? await other.app.inject({ method: "POST",url: "/api/v1/users/"+a.principalId+"/reset-credentials",
        headers: { ...owner,"idempotency-key": "reset-key" },payload: {} }) : operation === "disable" ?
        await other.app.inject({ method: "PATCH",url: "/api/v1/users/"+a.principalId,headers: owner,payload: { status: "disabled" } }) :
        await other.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: writer,
          payload: { currentPassword: "Writer-synthetic-password",newPassword: "Writer-new-synthetic-password" } });
      expect(result.statusCode,result.body).toBe(200);
      if (operation === "reset") {
        const replay = await f.app.inject({ method: "POST",url: "/api/v1/users/"+a.principalId+"/reset-credentials",
          headers: { ...owner,"idempotency-key": "reset-key" },payload: {} });
        expect(replay.statusCode).toBe(409);
        expect(await f.db.collection("audit_events").countDocuments({ action: "password:reset" })).toBe(1);
      }
      }
    } finally { resume.release(); }
    expect(await write).toBe(false);
    await counts(f,{ resource_groups: 0,resource_group_versions: 0 });
    expect(await f.db.collection("audit_events").countDocuments({ id: "held" })).toBe(0);
  } finally { await other.close(); await f.close(); }
},30000);

it("recovers the committed membership, reset and rotation after a lost majority acknowledgement",async () => {
  const f = await fixture();
  const uniqueApp = "iam-lost-"+randomUUID();
  const writer = await openDurableIam({ ...f.config,appName: uniqueApp,retries: 0 },options);
  async function loseAcknowledgement() {
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { appName: uniqueApp,
      failCommands: ["commitTransaction"],writeConcernError: { code: 64,errmsg: "test acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
  }
  try {
    const headers = await login(f.app);
    const ws = (await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,
      payload: { name: "Ack",description: "",type: "knowledge" } })).json().data.id;
    const add = { method: "POST" as const,url: "/api/v1/workspaces/"+ws+"/members",headers: { ...headers,"idempotency-key": "new-account" },
      payload: { email: "ack@example.test",role: "viewer" } };
    await loseAcknowledgement();
    expect((await writer.app.inject(add)).statusCode).toBe(500);
    const recovered = await f.app.inject(add);
    expect(recovered.statusCode,recovered.body).toBe(201);
    const member = apiContract.addMember.responses[201].parse(recovered.json()).data;
    expect(member.temporaryPassword).toBeUndefined();
    const reset = { method: "POST" as const,url: "/api/v1/users/"+member.user.id+"/reset-credentials",
      headers: { ...headers,"idempotency-key": "recover-password" },payload: {} };
    await loseAcknowledgement();
    expect((await writer.app.inject(reset)).statusCode).toBe(500);
    expect((await f.app.inject(reset)).statusCode).toBe(409);
    expect(await f.db.collection("iam_credentials").findOne({ userId: member.user.id })).toMatchObject({ credentialVersion: 2 });
    const freshReset = await f.app.inject({ ...reset,headers: { ...headers,"idempotency-key": "explicit-next-reset" } });
    const secret = apiContract.resetUserCredentials.responses[200].parse(freshReset.json()).data.temporaryPassword;
    const auth = await login(f.app,member.user.email,secret);
    const rotate = { method: "POST" as const,url: apiContract.changePassword.path,headers: auth,payload: { currentPassword: secret,newPassword: "Ack-new-synthetic-password" } };
    await loseAcknowledgement();
    expect((await writer.app.inject(rotate)).statusCode).toBe(500);
    expect((await f.app.inject(rotate)).statusCode).toBe(401);
    await login(f.app,member.user.email,rotate.payload.newPassword);
    expect(await f.db.collection("iam_credentials").findOne({ userId: member.user.id })).toMatchObject({ credentialVersion: 4 });
    expect(await f.db.collection("audit_events").countDocuments({ action: "password:change" })).toBe(1);
    expect(await f.db.collection("audit_events").countDocuments({ action: "user:provision" })).toBe(1);
    await counts(f,{ iam_accounts: 2,iam_credentials: 2,iam_memberships: 2,iam_receipts: 4 });
  } finally { await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" }); await writer.close(); await f.close(); }
},30000);
