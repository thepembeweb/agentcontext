import { mkdtempSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach,expect,it } from "vitest";
import { AcceptanceJournal,digest,phases,verifyNamespaceDecision } from "../scripts/acceptance-journal";

const roots: string[] = [];
const manifest = { runId: "0123456789abcdef",sha: "a".repeat(40),account: "123456789012",region: "us-east-1",
  namespace: "acceptance-0123456789abcdef",tenant: "pilot",roles: { admin: "admin",action: "action",orchestrator: "orchestrator",cleanup: "cleanup" },
  expiresAt: "2031-01-01T00:00:00.000Z",secrets: 1,versions: 2,maxSecretsManager: 16,maxSts: 5,maxIamSimulations: 1,maxSecretsManagerUsd: 0.41 };
function fixture() {
  const root = mkdtempSync(join(tmpdir(),"m611a-journal-")); roots.push(root);
  let now = Date.parse("2030-01-01T00:00:00Z");
  const open = () => new AcceptanceJournal(root,{ ...manifest,journalRoot: realpathSync(root) },() => new Date(now));
  open().initialize();
  return { root,open,expire: () => { now = Date.parse(manifest.expiresAt); } };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{ recursive: true,force: true }); });
it("spends request attempts across phases, including denial and cleanup, and digests a sanitised receipt",() => {
  const { open } = fixture();
  const calls = [["CreateSecret","PutSecretValue","DescribeSecret","ListSecretVersionIds"],["GetSecretValue","GetSecretValue"],
    ["GetSecretValue"],["SimulatePrincipalPolicy"],["DescribeSecret","DeleteSecret"]] as const;
  for (const [index,phase] of phases.entries()) {
    const run = open().start(phase); run.reserve("GetCallerIdentity")("success");
    run.identity("arn:aws:sts::123456789012:assumed-role/"+run.role+"/session");
    for (const op of calls[index]!) run.reserve(op)(phase === "orchestration-denied" ? "denied" : "success","synthetic-request-id");
    expect(() => run.reserve("GetSecretValue")).toThrow();
    run.finish();
    expect(() => open().start(phase)).toThrow();
  }
  const { receipt,sha256 } = open().receipt();
  expect(receipt.reserved).toEqual({ secretsManager: 9,sts: 5,iam: 1 });
  expect(receipt.unconfirmed).toBe(0);
  expect(sha256).toBe(digest(JSON.stringify(receipt)));
  expect(JSON.stringify(receipt)).not.toContain("/session");
});
it("retains a lost phase and cannot reset its budget on reopen or change the approved role",() => {
  const { open,root,expire } = fixture();
  const run = open().start("store"); run.reserve("GetCallerIdentity");
  expect(() => run.identity("arn:aws:sts::123456789012:assumed-role/action/session")).toThrow();
  expect(() => run.reserve("CreateSecret")).toThrow();
  run.identity("arn:aws:sts::123456789012:assumed-role/admin/session"); run.reserve("CreateSecret");
  const restart = spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",
    'import { AcceptanceJournal } from "./scripts/acceptance-journal.ts"; const j = new AcceptanceJournal(process.argv[1],JSON.parse(process.argv[2]),()=>new Date("2030-01-01")); try { j.start("store"); } catch { process.exit(j.receipt().receipt.reserved.secretsManager === 1 ? 23 : 24); }',
    root,JSON.stringify(open().scope)],{ encoding: "utf8" });
  expect(restart.status).toBe(23);
  expect(() => open().initialize()).toThrow();
  expect(() => open().start("store")).toThrow();
  expect(() => open().start("cleanup")).toThrow();
  expect(open().receipt().receipt.outcomes[0]?.status).toBe("uncertain");
  writeFileSync(join(root,manifest.namespace+".abandoned"),digest(JSON.stringify(open().scope)));
  expect(() => run.reserve("PutSecretValue")).toThrow();
  const clean = open().start("cleanup"); clean.reserve("GetCallerIdentity");
  expect(open().receipt().receipt.reserved).toEqual({ secretsManager: 1,sts: 2,iam: 0 });
  expire(); expect(() => clean.reserve("DescribeSecret")).toThrow();
  expect(() => new AcceptanceJournal(root,{ ...manifest,roles: { ...manifest.roles,action: "admin" } },() => new Date())).toThrow();
});

it("keeps an unsuccessful or unobserved phase incomplete after spending all its slots",() => {
  for (const failed of [true,false]) {
    const { open } = fixture();
    const run = open().start("store");
    run.reserve("GetCallerIdentity")("success");
    run.identity("arn:aws:sts::123456789012:assumed-role/admin/session");
    for (const op of ["CreateSecret","PutSecretValue","DescribeSecret"] as const) run.reserve(op)("success");
    const settle = run.reserve("ListSecretVersionIds");
    if (failed) settle("error");
    expect(() => run.finish()).toThrow();
    expect(() => open().start("action")).toThrow();
    expect(open().receipt().receipt.reserved.secretsManager).toBe(4);
  }
});

it("accepts only a matching evaluated denial with complete policy context",() => {
  const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:outside";
  const result = { EvalActionName: "secretsmanager:GetSecretValue",EvalResourceName: arn,EvalDecision: "implicitDeny" };
  expect(verifyNamespaceDecision({ EvaluationResults: [result] },arn)).toBeDefined();
  for (const change of [{ EvalDecision: "allowed" },{ MissingContextValues: ["aws:PrincipalTag/scope"] },{ EvalResourceName: "wrong" }]) {
    expect(() => verifyNamespaceDecision({ EvaluationResults: [{ ...result,...change }] },arn)).toThrow();
  }
});
