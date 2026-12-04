import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect,it } from "vitest";
import { openFixture,testProvider,value } from "./fixture";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

it("accepts write-only stdin, authenticates both operator tokens and keeps stdout and stderr free of material",async () => {
  const f = await openFixture(), material = value();
  const common = { workspaceId: f.actor.workspaceId,binding: f.binding,sessionToken: f.sessionToken,csrfToken: f.csrfToken };
  const forbidden = [material.privateKey,f.sessionToken,f.csrfToken];
  if (testProvider === "mongodb") {
    const cfg = await f.db.collection("secret_vault").findOne({});
    const key = await readFile(join(process.env.SECRET_KEY_DIRECTORY!,process.env.SECRET_ACTIVE_KEY_ID!));
    try { forbidden.push(cfg!.keys[0].confirmation,key.toString("hex"),key.toString("base64"),key.toString("base64url")); }
    finally { key.fill(0); }
  }
  async function command(input: unknown) {
    const child = spawn(process.execPath,["--import","tsx",fileURLToPath(new URL("../src/operator.ts",import.meta.url))],{
      stdio: ["pipe","pipe","pipe"],windowsHide: true,env: { ...process.env,MONGODB_DATABASE: f.database,
        MONGODB_URI: "mongodb://127.0.0.1:27171/?replicaSet=acrs&directConnection=true",CREDENTIAL_PROVIDER_MODE: "local-test",
        CREDENTIAL_NAMESPACE: "test",SECRET_MANAGEMENT_PROVIDER: process.env.AGENTCONTEXT_SECRET_TEST_PROVIDER ?? "aws-secrets-manager",CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",
        CREDENTIAL_RECEIPT_KEY: createHash("sha256").update("disposable-test-"+f.database).digest("hex") } });
    let stdout = "", stderr = "";
    child.stdout.on("data",b => { stdout += b.toString(); });
    child.stderr.on("data",b => { stderr += b.toString(); });
    const closed = once(child,"close");
    child.stdin.end(JSON.stringify(input));
    const [code] = await closed;
    // Never attach the output buffer itself to an assertion failure.
    expect(forbidden.some(s => stdout.includes(s) || stderr.includes(s))).toBe(false);
    return { code, safe: code === 0 ? JSON.parse(stdout) : null };
  }
  try {
    const status = await command({ ...common,action: "provider-status" });
    expect(status.safe).toMatchObject({ configuration: "ready",provider: process.env.AGENTCONTEXT_SECRET_TEST_PROVIDER ?? "aws-secrets-manager" });
    const submit = { ...common,action: "submit",command: { operationId: "operator",expectedRevision: 0,expiresAt: null,
      connectorId: f.binding.connectorId },material };
    expect((await command({ ...submit,csrfToken: "x".repeat(43) })).code).toBe(1);
    expect((await command(submit)).safe).toBe("stored");
    expect((await command({ ...common,action: "inspect",operationId: "operator" })).safe).toMatchObject({ active: false,state: "stored" });
    for (const action of ["verify-synthetic","activate","revoke","cleanup"]) {
      expect((await command({ ...common,action,operationId: "operator",
        ...(action === "revoke" && { expectedRevision: 1 }),...(action === "cleanup" && { expectedRevision: 2 }) })).code).toBe(0);
    }
  } finally { await f.close(); }
},90000);
