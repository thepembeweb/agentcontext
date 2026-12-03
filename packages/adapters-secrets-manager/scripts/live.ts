import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { SecretFailure,versionReference } from "@agentcontext/credential-management";
import { secretAdministration,secretInspection,secretResolution,secretRetirement,type Settings } from "../src/index";

const phases = ["store","action","orchestration-denied","wrong-namespace-denied","cleanup"] as const;
async function run() {
  const phase = process.argv[2];
  if (!phase || phase === "plan") {
    console.log(JSON.stringify({ phases,secrets: 1,plannedSecretsManagerRequests: 10,plannedIdentityChecks: 5,
      recoveryWindowDays: 7,requiresSeparateWorkloads: true }));
    return;
  }
  const config = z.object({ phase: z.enum(phases),account: z.string().regex(/^\d{12}$/u),
    region: z.enum(["us-east-1","us-west-2","eu-west-1"]),namespace: z.string().regex(/^acceptance-[a-z0-9-]{1,20}$/u),
    role: z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/u), approval: z.literal("approved-disposable-m611a") }).safeParse({
    phase,account: process.env.CREDENTIAL_AWS_ACCOUNT,region: process.env.CREDENTIAL_REGION,namespace: process.env.CREDENTIAL_NAMESPACE,
    role: process.env.CREDENTIAL_APPROVED_ROLE,approval: process.env.CREDENTIAL_LIVE_APPROVAL });
  if (!config.success) throw new SecretFailure("invalid-configuration");
  const { account,region,namespace,role } = config.data;
  const caller = JSON.parse(execFileSync("aws",["sts","get-caller-identity","--region",region,"--endpoint-url",
    "https://sts."+region+".amazonaws.com","--output","json","--no-cli-pager"],{ encoding: "utf8",timeout: 10000,
    env: { ...process.env,AWS_MAX_ATTEMPTS: "1" },stdio: ["ignore","pipe","pipe"] }));
  if (caller.Account !== account || typeof caller.Arn !== "string" || !caller.Arn.startsWith("arn:aws:sts::"+account+":assumed-role/"+role+"/")) {
    throw new SecretFailure("access-denied");
  }
  const settings: Settings = { account,region,environment: namespace,mode: "live" };
  const binding = { organisationId: "pilot",connectorId: "synthetic",originId: "pilot",ownerId: null,workspaceId: null,
    provider: "github" as const,authentication: "github-installation" as const };
  const original = versionReference(binding,"pilot-create"), next = versionReference(binding,"pilot-replacement");
  switch (config.data.phase) {
    case "store": {
      const writer = secretAdministration(settings), inspector = secretInspection(settings);
      try {
        for (const [ref,initial] of [[original,true],[next,false]] as const) {
          await writer.store(ref,{ authentication: binding.authentication,privateKey: "synthetic-"+randomBytes(32).toString("hex") },initial);
        }
        if (await inspector.inspect(next) !== "present") throw new SecretFailure("unknown-outcome");
      } finally { writer.close(); inspector.close(); }
      break;
    }
    case "action": {
      const reader = secretResolution(settings);
      try {
        const a = await reader.readExact(original,binding.authentication), b = await reader.readExact(next,binding.authentication);
        if (a.authentication !== "github-installation" || b.authentication !== "github-installation" ||
          !a.privateKey.startsWith("synthetic-") || a.privateKey === b.privateKey) throw new SecretFailure("unsupported-state");
      } finally { reader.close(); }
      break;
    }
    case "orchestration-denied":
    case "wrong-namespace-denied": {
      const reader = secretResolution(config.data.phase === "wrong-namespace-denied" ? { ...settings,environment: "outside-acceptance" } : settings);
      try {
        try { await reader.readExact(original,binding.authentication); }
        catch (e) { if (e instanceof SecretFailure && e.code === "access-denied") break; throw e; }
        throw new Error("denial missing");
      } finally { reader.close(); }
      break;
    }
    case "cleanup": {
      const cleanup = secretRetirement(settings);
      try { await cleanup.scheduleDeletion(original); } finally { cleanup.close(); }
    }
  }
  console.log(JSON.stringify({ phase,account,region,role,outcome: "observed" }));
}
run().catch(() => { console.error("Controlled acceptance failed"); process.exitCode = 1; });
