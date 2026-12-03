import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp,readFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { testDatabase } from "../../../packages/adapters-mongodb/test/database";
import { createBootstrap } from "../src/bootstrap";
import { ScryptPasswordHasher } from "../src/security";
import { email,password } from "./iam-conformance";

function worker(database: string,org: string,command: string,argument?: string) {
  const child = fork(new URL("./iam-process.ts",import.meta.url),[database,org,command,...(argument ? [argument] : [])],
    { execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  const message = Promise.race([once(child,"message").then(([m]) => m as unknown),
    exit.then(([code]) => { throw new Error("IAM worker exited before readiness: "+String(code)); })]);
  return { message,exit,async interrupt() { child.kill("SIGKILL"); await exit; },async stop() {
    if (child.connected) child.disconnect();
    await exit;
  } };
}
it("imports the file, recovers the receipt and authenticates the same session across server process restarts",async () => {
  const f = await testDatabase(), org = "organisation-northstar";
  const dir = await mkdtemp(join(tmpdir(),"ac-m62-")),path = join(dir,"owner.json");
  const servers: ReturnType<typeof worker>[] = [];
  try {
    await createBootstrap({ email,displayName: "Owner",password,path,clock: { now: () => new Date() },hasher: new ScryptPasswordHasher() });
    const original = await readFile(path,"utf8");
    const importers = [worker(f.database,org,"import",path),worker(f.database,org,"import",path)];
    expect((await Promise.all(importers.map(p => p.message))).sort()).toEqual(["already-committed","created"]);
    for (const importer of importers) expect((await importer.exit)[0]).toBe(0);
    expect(await readFile(path,"utf8")).toBe(original);
    expect(await f.db.collection("iam_credentials").findOne({ userId: "user-olivia" })).toMatchObject(JSON.parse(original).credential);
    const serve = async () => {
      const server = worker(f.database,org,"serve");
      servers.push(server);
      return { address: String(await server.message),server };
    };
    const a = await serve();
    const authentication = await fetch(a.address+apiContract.login.path,{ method: "POST",headers: { "content-type": "application/json" },body: JSON.stringify({ email,password }) });
    expect(authentication.status).toBe(200);
    const csrf = apiContract.login.responses[200].parse(await authentication.json()).data.csrfToken;
    const cookie = authentication.headers.getSetCookie().find(c => c.startsWith("agentcontext_session="))!.split(";")[0]!;
    const b = await serve();
    const me = (address: string) => fetch(address+apiContract.currentUser.path,{ headers: { cookie } });
    expect((await me(b.address)).status).toBe(200);
    await a.server.interrupt();
    const c = await serve();
    expect((await me(c.address)).status).toBe(200);
    const logout = await fetch(b.address+apiContract.logout.path,{ method: "POST",headers: { cookie,"x-csrf-token": csrf,"content-type": "application/json" },body: "{}" });
    expect(logout.status).toBe(204);
    expect((await me(c.address)).status).toBe(401);
    const history = worker(f.database,org,"history");
    expect(await history.message).toEqual(expect.arrayContaining([expect.objectContaining({ operation: "logout",principalId: "user-olivia" })]));
    expect((await history.exit)[0]).toBe(0);
    expect(await f.db.collection("iam_sessions").countDocuments({ revokedAt: null })).toBe(0);
    expect(await f.db.collection("iam_receipts").countDocuments({})).toBe(1);
  } finally {
    await Promise.all(servers.map(s => s.stop())); await f.close(); await rm(dir,{ recursive: true,force: true });
  }
},60000);
