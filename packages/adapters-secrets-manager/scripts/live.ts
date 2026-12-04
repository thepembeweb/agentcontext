import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { SecretFailure,versionReference } from "@agentcontext/credential-management";
import { secretAdministration,secretInspection,secretResolution,secretRetirement,type PilotTransport,type Settings } from "../src/index";
import { AcceptanceJournal,digest,phases,verifyNamespaceDecision } from "./acceptance-journal";

async function run() {
  const command = process.argv[2] ?? "plan";
  if (command === "plan") {
    console.log(JSON.stringify({ phases,secrets: 1,versions: 2,plannedSecretsManagerRequests: 9,maxSecretsManagerRequests: 16,
      maxSts: 5,iamPrincipalSimulations: 1,proposedSecretsManagerUsd: 0.41,recoveryWindowDays: 7,liveRequests: 0 }));
    return;
  }
  const root = process.env.CREDENTIAL_ACCEPTANCE_ROOT,manifest = process.env.CREDENTIAL_APPROVAL_FILE;
  if (!root || !manifest) throw Error("Missing operator approval");
  const approved = readFileSync(manifest,"utf8");
  if (digest(approved) !== process.env.CREDENTIAL_APPROVAL_SHA256) throw Error("Approval digest mismatch");
  const journal = new AcceptanceJournal(root,JSON.parse(approved),() => new Date());
  const scope = journal.scope;
  if (command === "receipt") { console.log(JSON.stringify(journal.receipt())); return; }
  if (process.platform === "win32" || execFileSync("git",["rev-parse","HEAD"],{ encoding: "utf8" }).trim() !== scope.sha ||
    process.env.CREDENTIAL_LIVE_APPROVAL !== "approved-disposable-m611a") throw Error("Unapproved deployment");
  execFileSync("git",["diff","--quiet","HEAD","--","packages/adapters-secrets-manager","packages/credential-management","pnpm-lock.yaml"],{ stdio: "ignore" });
  if (command === "init") { journal.initialize(); return; }
  const phase = z.enum(phases).parse(command);
  const session = z.object({ accessKeyId: z.string().regex(/^ASIA[A-Z0-9]{16}$/u),secretAccessKey: z.string().min(1),
    sessionToken: z.string().min(1) }).parse({ accessKeyId: process.env.AWS_ACCESS_KEY_ID,secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN });
  const phaseRun = journal.start(phase);
  // Supply the same captured workload session to the SDK and CLI. No profile, role chaining or implicit identity refresh.
  const cliEnv = { PATH: process.env.PATH,AWS_ACCESS_KEY_ID: session.accessKeyId,AWS_SECRET_ACCESS_KEY: session.secretAccessKey,
    AWS_SESSION_TOKEN: session.sessionToken,AWS_MAX_ATTEMPTS: "1",AWS_EC2_METADATA_DISABLED: "true",AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null" };
  const cli = (args: string[],endpoint: string): unknown => JSON.parse(execFileSync("aws",[...args,"--region",scope.region,
    "--endpoint-url",endpoint,"--output","json","--no-cli-pager"],{ env: cliEnv,encoding: "utf8",timeout: 10000,stdio: ["ignore","pipe","pipe"] }));
  const identityObserved = phaseRun.reserve("GetCallerIdentity");
  const caller = z.object({ Account: z.literal(scope.account),Arn: z.string() }).parse(cli(["sts","get-caller-identity"],
    "https://sts."+scope.region+".amazonaws.com"));
  identityObserved("success");
  phaseRun.identity(caller.Arn);
  const pilot: PilotTransport = { session,reserve: phaseRun.reserve };
  const settings: Settings = { account: scope.account,region: scope.region,environment: scope.namespace,mode: "live" };
  const binding = { organisationId: scope.tenant,connectorId: "synthetic",originId: "pilot",ownerId: null,workspaceId: null,
    provider: "github" as const,authentication: "github-installation" as const };
  const original = versionReference(binding,"pilot-create"),next = versionReference(binding,"pilot-replacement");
  switch (phase) {
    case "store": {
      const writer = secretAdministration(settings,undefined,pilot),inspector = secretInspection(settings,undefined,pilot);
      try {
        const a = randomBytes(32).toString("hex"),b = randomBytes(32).toString("hex");
        journal.rememberValues([a,b]);
        await writer.store(original,{ authentication: binding.authentication,privateKey: a },true);
        await writer.store(next,{ authentication: binding.authentication,privateKey: b },false);
        if (await inspector.inspect(next) !== "present") throw Error("Missing version");
      } finally { writer.close(); inspector.close(); }
      break;
    }
    case "action":
    case "orchestration-denied": {
      const reader = secretResolution(settings,undefined,pilot);
      try {
        if (phase === "action") {
          const a = await reader.readExact(original,binding.authentication),b = await reader.readExact(next,binding.authentication);
          if (a.authentication !== binding.authentication || b.authentication !== binding.authentication || a.privateKey === b.privateKey ||
            !journal.matchValues([a.privateKey,b.privateKey])) throw Error("Version mismatch");
        } else {
          try { await reader.readExact(original,binding.authentication); }
          catch (e) { if (e instanceof SecretFailure && e.code === "access-denied") break; throw e; }
          throw Error("Expected denied read on the previously verified existing version");
        }
      } finally { reader.close(); }
      break;
    }
    case "wrong-namespace-denied": {
      const arn = "arn:aws:secretsmanager:"+scope.region+":"+scope.account+":secret:agentcontext/outside-acceptance/70696c6f74/"+original.credentialId+"-PILOT0";
      const policyObserved = phaseRun.reserve("SimulatePrincipalPolicy");
      verifyNamespaceDecision(cli(["iam","simulate-principal-policy","--policy-source-arn","arn:aws:iam::"+scope.account+":role/"+phaseRun.role,
        "--action-names","secretsmanager:GetSecretValue","--resource-arns",arn,"--no-paginate"],"https://iam.amazonaws.com"),arn);
      policyObserved("success");
      break;
    }
    case "cleanup": {
      const cleanup = secretRetirement(settings,undefined,pilot);
      try { await cleanup.scheduleDeletion(original); } finally { cleanup.close(); }
    }
  }
  phaseRun.finish();
  console.log(JSON.stringify({ phase,outcome: "observed" }));
}
run().catch(() => { console.error("Controlled acceptance incomplete"); process.exitCode = 1; });
