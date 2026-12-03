import { createHash } from "node:crypto";
import { closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,readdirSync,realpathSync,writeFileSync } from "node:fs";
import { isAbsolute,join } from "node:path";
import { z } from "zod";
import type { SecretDiagnostic } from "../src/index";

export const phases = ["store","action","orchestration-denied","wrong-namespace-denied","cleanup"] as const;
export type Phase = typeof phases[number];
const role = z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/u);
export const approval = z.object({
  runId: z.string().regex(/^[a-f0-9]{16}$/u),sha: z.string().regex(/^[a-f0-9]{40}$/u),
  account: z.string().regex(/^\d{12}$/u),region: z.enum(["us-east-1","us-west-2","eu-west-1"]),
  namespace: z.string(),journalRoot: z.string(),tenant: z.literal("pilot"),roles: z.object({ admin: role,action: role,orchestrator: role,cleanup: role }).strict(),
  expiresAt: z.string().datetime(),secrets: z.literal(1),versions: z.literal(2),maxSecretsManager: z.literal(16),
  maxSts: z.literal(5),maxIamSimulations: z.literal(1),maxSecretsManagerUsd: z.literal(0.41)
}).strict().refine(a => a.namespace === "acceptance-"+a.runId && new Set(Object.values(a.roles)).size === 4);
export type Approval = z.infer<typeof approval>;
const phaseRoles = { store: "admin",action: "action","orchestration-denied": "orchestrator","wrong-namespace-denied": "action",cleanup: "cleanup" } as const;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function verifyNamespaceDecision(result: unknown,arn: string) {
  return z.object({ EvaluationResults: z.tuple([z.object({ EvalActionName: z.literal("secretsmanager:GetSecretValue"),
    EvalResourceName: z.literal(arn),EvalDecision: z.enum(["explicitDeny","implicitDeny"]),
    MissingContextValues: z.array(z.never()).optional() })]) }).parse(result);
}
const slots = {
  store: ["GetCallerIdentity","CreateSecret","PutSecretValue","DescribeSecret","ListSecretVersionIds"],
  action: ["GetCallerIdentity","GetSecretValue","GetSecretValue"],
  "orchestration-denied": ["GetCallerIdentity","GetSecretValue"],
  "wrong-namespace-denied": ["GetCallerIdentity","SimulatePrincipalPolicy"],
  cleanup: ["GetCallerIdentity","DescribeSecret","DeleteSecret"]
} as const;
type Operation = SecretDiagnostic["operation"] | "GetCallerIdentity" | "SimulatePrincipalPolicy";

// The operator provisions a durable append-only shared directory. Each slot is created exclusively.
// A crash, failed write or lost acknowledgement spends that slot, even across processes.
function syncDirectory(directory: string) {
  if (process.platform === "win32") return; // Live operation requires a POSIX shared journal.
  const fd = openSync(directory,"r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export class AcceptanceJournal {
  readonly scope: Approval;
  readonly directory: string;
  constructor(root: string,approved: unknown,readonly now: () => Date) {
    const parsed = approval.parse(approved);
    Object.freeze(parsed.roles);
    this.scope = Object.freeze(parsed);
    if (!isAbsolute(root) || realpathSync(root) !== this.scope.journalRoot) throw Error("Approved shared journal required");
    this.directory = join(root,this.scope.namespace);
  }
  private put(name: string,value: unknown) {
    const fd = openSync(join(this.directory,name),"wx",0o640);
    try { writeFileSync(fd,JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(this.directory);
  }
  private get(name: string): unknown { return JSON.parse(readFileSync(join(this.directory,name),"utf8")); }
  private check() {
    if (this.get("approval") !== digest(JSON.stringify(this.scope)) || !(this.now().getTime() < Date.parse(this.scope.expiresAt))) throw Error("Approval unavailable");
  }
  initialize() {
    if (!(this.now().getTime() < Date.parse(this.scope.expiresAt))) throw Error("Approval expired");
    mkdirSync(this.directory,{ mode: 0o700 });
    syncDirectory(join(this.directory,".."));
    this.put("approval",digest(JSON.stringify(this.scope)));
    this.put("started",this.now().toISOString());
  }
  // Operator-owned evidence outside the workload-writable directory. It names the abandoned
  // run and attests its workers were stopped before cleanup. The same cleanup slots are used.
  private abandoned() {
    const path = join(this.directory,"..",this.scope.namespace+".abandoned");
    return existsSync(path) && readFileSync(path,"utf8").trim() === digest(JSON.stringify(this.scope));
  }
  start(phase: Phase) {
    this.check();
    const prior = phases[phases.indexOf(phase)-1];
    if (prior && !existsSync(join(this.directory,prior+".done")) && !(phase === "cleanup" && this.abandoned())) throw Error("Preceding phase incomplete");
    this.put(phase+".start",this.now().toISOString());
    let index = 0;
    return {
      role: this.scope.roles[phaseRoles[phase]],
      reserve: (operation: Operation) => {
        this.check();
        if ((phase !== "cleanup" && this.abandoned()) || slots[phase][index] !== operation ||
          (index > 0 && !existsSync(join(this.directory,phase+".identity")))) throw Error("Unapproved request");
        const key = phase+"."+index;
        this.put(key+".attempt",{ operation,at: this.now().toISOString() });
        index++;
        return (outcome: "success" | "denied" | "error",requestId?: string) => {
          this.put(key+".observed",{ operation,outcome,requestIdDigest: requestId ? digest(requestId) : null });
        };
      },
      identity: (sessionArn: string) => {
        if (!sessionArn.startsWith("arn:aws:sts::"+this.scope.account+":assumed-role/"+this.scope.roles[phaseRoles[phase]]+"/")) throw Error("Unexpected workload");
        this.put(phase+".identity",{ role: this.scope.roles[phaseRoles[phase]],sessionDigest: digest(sessionArn) });
      },
      finish: () => {
        this.check();
        if (index !== slots[phase].length || !existsSync(join(this.directory,phase+".identity"))) throw Error("Incomplete phase");
        for (const [ordinal,operation] of slots[phase].entries()) {
          const outcome = phase === "orchestration-denied" && operation === "GetSecretValue" ? "denied" : "success";
          z.object({ operation: z.literal(operation),outcome: z.literal(outcome) }).parse(this.get(phase+"."+ordinal+".observed"));
        }
        this.put(phase+".done",this.now().toISOString());
      }
    };
  }
  rememberValues(values: readonly string[]) { this.check(); this.put("value-digests",values.map(digest)); }
  matchValues(values: readonly string[]) { this.check(); return JSON.stringify(this.get("value-digests")) === JSON.stringify(values.map(digest)); }
  receipt() {
    if (this.get("approval") !== digest(JSON.stringify(this.scope))) throw Error("Approval mismatch");
    const names = readdirSync(this.directory).sort();
    const attempts = names.filter(n => n.endsWith(".attempt")).map(n => z.object({ operation: z.string(),at: z.string().datetime() }).parse(this.get(n)));
    const sts = attempts.filter(a => a.operation === "GetCallerIdentity").length, iam = attempts.filter(a => a.operation === "SimulatePrincipalPolicy").length;
    const sm = attempts.length-sts-iam;
    const observations = names.filter(n => n.endsWith(".observed")).map(n => this.get(n));
    const outcomes = phases.map(phase => ({ phase,status: names.includes(phase+".done") ? "observed" : names.includes(phase+".start") ? "uncertain" : "pending",
      workload: names.includes(phase+".identity") ? this.get(phase+".identity") : null }));
    const receipt = { approved: this.scope,startedUtc: this.get("started"),completedUtc: names.includes("cleanup.done") ? this.get("cleanup.done") : null,
      planned: { secretsManager: 9,sts: 5,iam: 1 },reserved: { secretsManager: sm,sts,iam },observations,unconfirmed: attempts.length-observations.length,outcomes,
      observedSecrets: names.includes("store.done") ? 1 : null,cleanup: names.includes("cleanup.done") ? "scheduled-seven-days" : "unconfirmed",
      maximumEstimatedSecretsManagerUsd: (0.4+sm*0.05/10000).toFixed(6),namespaceEvidence: "IAM principal policy simulation only",
      remainingEvidence: "Correlate CloudTrail with session digests, verify final deletion and assess role escalation and deployment controls." };
    return { receipt,sha256: digest(JSON.stringify(receipt)) };
  }
}
