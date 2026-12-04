import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiContract, awsAccessProfile } from "@agentcontext/contracts";
import { configureVault, loadKeyring } from "@agentcontext/adapters-mongodb/secrets";
import { composeAwsSetup } from "@agentcontext/credential-worker/aws-setup";
import { expect,it } from "vitest";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { openDurableIam } from "../src/durable-iam";
import { credentials,login } from "./iam-conformance";
import { bootstrap,options } from "./iam-fixture";

it("enforces live setup transport validation, administrator authority and no-store protected disclosure",async () => {
  const f = await testDatabase();
  const directory = await mkdtemp(join(tmpdir(),"ac-aws-setup-http-"));
  const active = "aws-setup-local-v1", key = join(directory,active), wrongDirectory = join(directory,"mismatch");
  const wrongKey = join(wrongDirectory,active);
  await mkdir(wrongDirectory);
  await writeFile(key,randomBytes(32),{ flag: "wx",mode: 0o400 });
  await writeFile(wrongKey,randomBytes(32),{ flag: "wx",mode: 0o400 });
  const env = { SECRET_DEPLOYMENT_ID: "test",SECRET_KEY_DIRECTORY: directory,SECRET_ACTIVE_KEY_ID: active,
    CREDENTIAL_RECEIPT_KEY: randomBytes(32).toString("hex"),AWS_SETUP_ACTION_ROLE_ARN: "arn:aws:iam::123456789012:role/offline-action" };
  let host: Awaited<ReturnType<typeof openDurableIam>> | undefined;
  let inconsistent: Awaited<ReturnType<typeof openDurableIam>> | undefined;
  try {
    await bootstrap(f.runtime);
    await configureVault(f.runtime,"test",await loadKeyring({ directory,active,retained: [] }),options.clock,"initialize",active);
    host = await openDurableIam(testSettings(f.database),{ ...options,composeAwsSetup: (runtime,clock,ids) => composeAwsSetup(runtime,clock,ids,env) });
    const { app } = host, headers = await login(app);
    const base = apiContract.createManagedAwsSetup.path;
    const command = { accountId: "000000000000",partition: "aws",accessProfile: awsAccessProfile,enabledRegions: ["af-south-1"],
      stackRegion: "us-east-1",operationId: "offline-live-transport" };
    inconsistent = await openDurableIam(testSettings(f.database),{ ...options,composeAwsSetup: (runtime,clock,ids) =>
      composeAwsSetup(runtime,clock,ids,{ ...env,SECRET_KEY_DIRECTORY: wrongDirectory }) });
    const blocked = await inconsistent.app.inject({ method: "POST",url: base,headers,payload: command });
    expect(blocked.statusCode,blocked.body).toBe(201);
    const pending = apiContract.createManagedAwsSetup.responses[201].parse(blocked.json()).data;
    expect(pending.progress).toBe("storage_unavailable");
    expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
    expect(await f.db.collection("secret_material").countDocuments()).toBe(0);
    expect((await app.inject({ method: "POST",url: base,headers,payload: { ...command,trustedPrincipal: "*" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST",url: base,headers: { cookie: headers.cookie },payload: command })).statusCode).toBe(403);
    const created = await app.inject({ method: "POST",url: base,headers,payload: command });
    expect(created.statusCode,created.body).toBe(201);
    const setup = apiContract.createManagedAwsSetup.responses[201].parse(created.json()).data;
    expect(setup).toMatchObject({ id: pending.id,mode: "live",progress: "template_ready",status: "pending_setup" });
    const body = { expectedRevision: setup.setupRevision }, url = `${base}/${setup.id}`;
    const template = await app.inject({ method: "POST",url: `${url}/template`,headers,payload: body });
    expect(template.statusCode).toBe(200);
    expect((await app.inject({ method: "POST",url: `${url}/parameters`,headers: { ...headers,origin: "https://other.example.test" },payload: body })).statusCode).toBe(403);
    const protectedResponse = await app.inject({ method: "POST",url: `${url}/parameters`,headers,payload: body });
    expect(protectedResponse.statusCode).toBe(200);
    expect(protectedResponse.headers["cache-control"]).toBe("no-store");
    const { externalId,digest } = apiContract.readManagedAwsParameters.responses[200].parse(protectedResponse.json()).data;
    expect(apiContract.readManagedAwsTemplate.responses[200].parse(template.json()).data.digest).toBe(digest);
    const ordinary = await Promise.all([app.inject({ method: "GET",url,headers }),app.inject({ method: "GET",url: base,headers })]);
    expect(ordinary.every(response => response.statusCode === 200)).toBe(true);
    expect(JSON.stringify([created.body,template.body,...ordinary.map(response => response.body)])).not.toContain(externalId);
    const syntheticVerification = await app.inject({ method: "POST",url: `/api/v1/organisation/aws-connectors/${setup.id}/operations`,
      headers,payload: { operation: "verify",expectedRevision: setup.accessRevision } });
    expect(syntheticVerification.statusCode).toBe(404);

    const workspace = await app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,
      payload: { name: "AWS setup test",description: "",type: "agent" } });
    const ws = apiContract.createWorkspace.responses[201].parse(workspace.json()).data.id;
    const provisioned = await app.inject({ method: "POST",url: `/api/v1/workspaces/${ws}/members`,headers,
      payload: { email: "setup-member@example.test",role: "owner" } });
    const member = apiContract.addMember.responses[201].parse(provisioned.json()).data;
    const initial = await login(app,member.user.email,member.temporaryPassword);
    const changed = await app.inject({ method: "POST",url: apiContract.changePassword.path,headers: initial,
      payload: { currentPassword: member.temporaryPassword,newPassword: "Local-test-setup-password-2026" } });
    const other = credentials(changed);
    expect((await app.inject({ method: "GET",url: base,headers: other })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST",url: `${url}/parameters`,headers: other,payload: body })).statusCode).toBe(404);
    const verification = { operation: "verify",operationId: "authorised-test",expectedRevision: setup.setupRevision };
    expect((await app.inject({ method: "POST",url: `${url}/operations`,headers: other,payload: verification })).statusCode).toBe(404);
    for (const key of ["roleArn","externalId","enabledRegions"]) expect((await app.inject({ method: "POST",url: `${url}/operations`,
      headers,payload: { ...verification,[key]: "untrusted" } })).statusCode).toBe(400);
    expect(await f.db.collection("connector_activations").countDocuments()).toBe(0);
    expect(await f.db.collection("connector_shares").countDocuments()).toBe(0);
    console.log(JSON.stringify({ offlineTemplateDigest: digest,templateVersion: setup.templateVersion }));
  } finally {
    await inconsistent?.close();
    await host?.close();
    await f.close();
    await unlink(wrongKey);
    await rmdir(wrongDirectory);
    await unlink(key);
    await rmdir(directory);
  }
},30_000);
