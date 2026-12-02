import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor,clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { firstOwner } from "../src/iam-operator";
import { openDurableIam } from "../src/durable-iam";
import { CryptoSessionTokenProvider,ScryptPasswordHasher } from "../src/security";
import { email,password } from "./iam-conformance";

export const org = actor.organisationId;
export const options = { organisationId: org,origin: "https://iam.example.test",clock };
const ids = { next: (p: string) => p === "user" ? actor.principalId : p+"-"+randomUUID() };
export const bootstrap = (r: MongoInfrastructure) => firstOwner(r,org,email,"Operator",password,clock,ids,new ScryptPasswordHasher());
export async function fixture() {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const config = testSettings(f.database), host = await openDurableIam(config,options);
    return { ...f,host,config,app: host.app,close: async () => { await host.close(); await f.close(); } };
  } catch (e) { await f.close(); throw e; }
}
export async function counts(f: Awaited<ReturnType<typeof testDatabase>>,expected: Record<string,number>) {
  for (const [name,total] of Object.entries(expected)) expect(await f.db.collection(name).countDocuments({}),name).toBe(total);
}
export function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release,wait };
}
export async function identity(f: Awaited<ReturnType<typeof fixture>>,cookie: string,workspaceId: string) {
  const secretHash = await new CryptoSessionTokenProvider().hash(cookie.slice(cookie.indexOf("=")+1));
  const session = await f.db.collection("iam_sessions").findOne({ organisationId: org,secretHash });
  return { organisationId: org,workspaceId,principalId: String(session!.userId),sessionId: String(session!.id) };
}
