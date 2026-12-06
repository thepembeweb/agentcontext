import { createHash,randomBytes,randomUUID } from "node:crypto";
import { IamState,MongoCredentialLifecycle,MongoInfrastructure,type Attribution } from "@agentcontext/adapters-mongodb";
import { type CredentialBinding } from "@agentcontext/credential-management";
import { composeStorage,mountSettings } from "../src/provider";
import { configureVault,loadKeyring,vaultAccess } from "@agentcontext/adapters-mongodb/secrets";
import { configuredProvider } from "@agentcontext/credential-management";
import { credentialPermission } from "../src/permission";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";

export const testProvider = configuredProvider(process.env.AGENTCONTEXT_SECRET_TEST_PROVIDER ?? "aws-secrets-manager");
export function fixtureStorage(runtime: MongoInfrastructure) {
  return composeStorage(runtime,{ ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test" },clock);
}
export async function fixturePorts(runtime: MongoInfrastructure) {
  const storage = await fixtureStorage(runtime);
  return { writer: await storage.writer(),reader: await storage.reader(),inspector: storage.inspector(),cleanup: storage.retirement() };
}
export const aws = { mode: "local-test",environment: "test",account: "123456789012",region: "us-east-1" } as const;
export const target = { providerResourceId: "sample",capability: "read",region: null } as const;
export const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
export function identities(database: string) {
  const organisationId = database,workspaceId = "workspace";
  const actor: Attribution = { organisationId,workspaceId,principalId: "manager",sessionId: "session-manager" };
  const second = { ...actor,principalId: "replacement",sessionId: "session-replacement" };
  const binding: CredentialBinding = { organisationId,workspaceId: null,ownerId: null,connectorId: "connector",
    originId: "installation",provider: "github",authentication: "github-installation" };
  return { actor,second,binding };
}
export const fixtureAccess = async () => vaultAccess("test",await loadKeyring(mountSettings(process.env)));
export function lifecycle(runtime: MongoInfrastructure,trustedClock = clock) {
  return new MongoCredentialLifecycle(runtime,trustedClock,{ next: () => randomUUID() },credentialPermission(trustedClock),
    createHash("sha256").update("disposable-test-"+runtime.db.databaseName).digest(),testProvider,fixtureAccess);
}
export async function seedCredentialActors(runtime: MongoInfrastructure, organisationId = runtime.db.databaseName) {
  const { actor,second,binding } = identities(organisationId), now = clock.now().toISOString();
  const sessionToken = randomBytes(32).toString("base64url"),csrfToken = randomBytes(32).toString("base64url");
  const digest = (token: string) => createHash("sha256").update(token).digest("base64url");
  await runtime.transaction("seed-credential-test",async tx => {
    const state = new IamState(tx,actor.organisationId), base = { schemaVersion: 1,organisationId: actor.organisationId };
    await state.insert("iam_organisations",{ schemaVersion: 1,id: actor.organisationId,name: "Synthetic",slug: "synthetic",
      status: "active",createdAt: now,updatedAt: now,connectorPolicy: { allowIndependentConnectors: true },
      publicationPolicy: { requireIndependentReview: true },revision: 1,fence: 1,singleton: "organisation" });
    await state.insert("iam_workspaces",{ ...base,id: actor.workspaceId,name: "Synthetic",nameKey: "synthetic",description: "",
      type: "agent",publicationPolicy: "require-independent-reviewer",createdBy: actor.principalId,createdAt: now,updatedAt: now });
    for (const a of [actor,second]) {
      const id = a.principalId;
      await state.insert("iam_accounts",{ ...base,id,email: id+"@example.test",organisationRole: "organisation-owner",displayName: id,status: "active",
        mustChangePassword: false,createdAt: now,updatedAt: now,lastLoginAt: null });
      await state.insert("iam_credentials",{ ...base,userId: id,credentialVersion: 1,passwordChangedAt: now,
        passwordHash: ["scrypt",32768,8,3,randomBytes(16).toString("base64url"),randomBytes(32).toString("base64url")].join("$") });
      await state.insert("iam_sessions",{ ...base,id: a.sessionId,userId: id,createdAt: now,lastActivityAt: now,
        expiresAt: "2099-01-01T00:00:00.000Z",revokedAt: null,credentialVersion: 1,
        secretHash: a === actor ? digest(sessionToken) : randomBytes(32).toString("base64url"),
        csrfSecretHash: a === actor ? digest(csrfToken) : randomBytes(32).toString("base64url") });
      await state.insert("iam_memberships",{ ...base,workspaceId: a.workspaceId,id: "member-"+id,userId: id,status: "active",
        role: "owner",createdAt: now,updatedAt: now,createdBy: actor.principalId });
    }
    await state.insert("workspace_modes",{ ...base,workspaceId: actor.workspaceId,mode: "managed",status: "active",
      generation: 1,revision: 1,fence: 1,dependencyRevision: 1,authorityRevision: 1 });
    await state.insert("connector_activations",{ ...base,workspaceId: actor.workspaceId,id: binding.connectorId,
      originId: binding.originId,mode: "managed",revision: 1,status: "active",resources: [{ member: {
        connectorId: binding.connectorId,provider: "github",kind: "repository",region: null,providerResourceId: "sample" },capabilities: ["read"] }] });
    await state.insert("connector_shares",{ ...base,workspaceId: actor.workspaceId,id: "share",revision: 1,connectorId: binding.connectorId,status: "active" });
  });
  return { actor,second,binding,sessionToken,csrfToken };
}
export async function openFixture(trustedClock = clock,initialize = true,database?: Awaited<ReturnType<typeof testDatabase>>) {
  if (process.env.AGENTCONTEXT_TEST_STACK !== "m611a") throw Error("Expected isolated M6.11A test stack");
  const f = database ?? await testDatabase();
  try {
    if (initialize && testProvider === "mongodb") {
      const keys = await loadKeyring(mountSettings(process.env));
      await configureVault(f.runtime,"test",keys,clock,"initialize",keys.active);
    }
    return { ...f,...await seedCredentialActors(f.runtime),service: lifecycle(f.runtime,trustedClock) };
  } catch (error) { await f.close(); throw error; }
}
export const openChild = (database: string) => MongoInfrastructure.open(testSettings(database));
export const value = () => ({ authentication: "github-installation" as const,privateKey: "synthetic-canary-"+randomBytes(32).toString("hex") });

// Deterministically reproduce the synthetic input in separate disposable test processes.
export const crashMaterial = (database: string) => ({ authentication: "github-installation" as const,
  privateKey: "synthetic-canary-"+createHash("sha256").update("synthetic-test-value/"+database).digest("hex") });
