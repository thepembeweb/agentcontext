import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { loginThrottle,MongoInfrastructure,IamState } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { firstOwner } from "../src/iam-operator";
import { openDurableIam } from "../src/durable-iam";
import { ScryptPasswordHasher } from "../src/security";
import { credentials,email,login,password } from "./iam-conformance";

it("preserves the last usable workspace and organisation owners across competing changes",async () => {
  const f = await testDatabase(),org = "org-owners", config = testSettings(f.database);
  const options = { organisationId: org,origin: "https://iam.example.test" };
  const clock = { now: () => new Date() },ids = { next: (p: string) => p+"-"+randomUUID() };
  try {
    await firstOwner(f.runtime,org,email,"Initial owner",password,clock,ids,new ScryptPasswordHasher());
    const one = await openDurableIam(config,options),two = await openDurableIam(config,options);
    try {
      const a = await login(one.app);
      const aId = (await one.app.inject({ method: "GET",url: apiContract.currentUser.path,headers: a })).json().data.id;
      const create = await one.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers: a,payload: { name: "W",description: "",type: "agent" } });
      const ws = create.json().data.id,members = "/api/v1/workspaces/"+ws+"/members";
      const rows = (await one.app.inject({ method: "GET",url: members,headers: a })).json().data;
      const firstMembership = rows[0].membership.id;
      const promotion = await one.app.inject({ method: "POST",url: members,headers: a,payload: { email: "owner2@example.test",role: "owner" } });
      const { user,temporaryPassword,membership } = promotion.json().data;
      expect((await one.app.inject({ method: "DELETE",url: members+"/"+firstMembership,headers: a })).statusCode).toBe(409);
      const temp = await login(two.app,user.email,temporaryPassword);
      const changed = await two.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temp,
        payload: { currentPassword: temporaryPassword,newPassword: "Second-synthetic-password" } });
      const initial = credentials(changed);
      expect((await one.app.inject({ method: "PATCH",url: "/api/v1/users/"+user.id,headers: a,payload: { organisationRole: "organisation-owner" } })).statusCode).toBe(200);
      expect((await two.app.inject({ method: "GET",url: apiContract.currentUser.path,headers: initial })).statusCode).toBe(401);
      const b = await login(two.app,user.email,"Second-synthetic-password");
      const work = await Promise.all([[one,a,firstMembership],[two,b,membership.id] as const].map(async (data) => {
        const [host,headers,id] = data as readonly [typeof one,typeof a,string];
        return (await host.app.inject({ method: "PATCH",url: members+"/"+id,headers,payload: { role: "viewer" } })).statusCode;
      }));
      expect(work.sort()).toEqual([204,409]);
      const demote = await Promise.all([one.app.inject({ method: "PATCH",url: "/api/v1/users/"+aId,headers: a,payload: { organisationRole: "organisation-member" } }),
        two.app.inject({ method: "PATCH",url: "/api/v1/users/"+user.id,headers: b,payload: { organisationRole: "organisation-member" } })]);
      expect(demote.filter(r => r.statusCode === 200)).toHaveLength(1);
      expect(await f.db.collection("iam_accounts").countDocuments({ status: "active",mustChangePassword: false,organisationRole: "organisation-owner" })).toBe(1);
      expect(await f.db.collection("iam_memberships").countDocuments({ status: "active",role: "owner" })).toBe(1);
      expect(await f.db.collection("audit_events").countDocuments({ action: "membership:update",outcome: "success" })).toBe(1);
    } finally { await two.close(); await one.close(); }
  } finally { await f.close(); }
},30000);

it("rolls back bootstrap audit collision, retires a timed-out IAM writer and allows a fresh writer",async () => {
  const f = await testDatabase(), org = "org-rollback", cfg = testSettings(f.database);
  const clock = { now: () => new Date() }, ids = { next: (p: string) => p+"-initial" };
  const slow = await MongoInfrastructure.open({ ...cfg, transactionMS: 350 });
  try {
    const first = () => firstOwner(f.runtime,org,email,"Owner",password,clock,ids,new ScryptPasswordHasher());
    await f.db.collection("audit_events").insertOne({ schemaVersion: 1,id: "audit-initial",organisationId: org,workspaceId: null,
      actorId: null,action: "login",resourceType: "authentication",resourceId: null,outcome: "failure",requestId: "old",timestamp: clock.now().toISOString(),metadata: {} });
    await expect(first()).rejects.toThrow();
    for (const name of ["iam_accounts","iam_credentials","iam_changes","iam_receipts","iam_organisations"]) expect(await f.db.collection(name).countDocuments({}),name).toBe(0);
    await f.db.collection("audit_events").deleteOne({ id: "audit-initial" });
    await first();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let result!: Promise<string>, acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const timed = slow.transaction("test-iam-timeout",async tx => {
      const state = new IamState(tx,org);
      await state.fence(await state.revision(),true);
      result = held.then(async () => { try { await state.revision(); return "unexpected"; } catch { return "retired"; } });
      acquired(); await held;
    });
    await ready;
    await expect(timed).rejects.toMatchObject({ code: "timeout" });
    release(); expect(await result).toBe("retired");
    await f.runtime.transaction("test-next-iam-writer",async tx => {
      const state = new IamState(tx,org);
      expect(await state.revision()).toBe(2);
      await state.fence(2);
    });
    expect(await f.db.collection("audit_events").countDocuments({})).toBe(1);
    const limiter = loginThrottle(f.runtime,org);
    const date = new Date();
    for (let i=0;i<5;i++) expect(await limiter.consume("window",date)).toBe(true);
    expect(await limiter.consume("window",date)).toBe(false);
    expect(await limiter.consume("window",new Date(date.getTime()+900000))).toBe(true);
  } finally { await slow.close(); await f.close(); }
},30000);
