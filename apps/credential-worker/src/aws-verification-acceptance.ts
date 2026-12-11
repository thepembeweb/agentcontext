import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { apiContract, AwsSetupCreate, AwsSetupStatus } from "@agentcontext/contracts";

const manifest = AwsSetupCreate.pick({ accountId: true,enabledRegions: true }).extend({
  installationId: AwsSetupStatus.shape.id,expectedRevision: AwsSetupStatus.shape.setupRevision,
  expectedRoleArn: AwsSetupStatus.shape.expectedRoleArn,logFunctions: AwsSetupStatus.shape.logFunctions,
  operationId: AwsSetupCreate.shape.operationId,origin: z.string().url(),expiresAt: TimestampDto,
  dedicatedNonProductionAccount: z.literal(true),approveExternalIdControls: z.literal(true),revokeDisposableSession: z.literal(true)
});
const admission = z.object({ sessionToken: z.string().regex(/^[\w-]{43}$/u),csrfToken: z.string().regex(/^[\w-]{43}$/u) }).strict();
async function run() {
  if (process.argv[2] === "plan") {
    console.log(JSON.stringify({ live: false, steps: ["inspect-reviewed-installation","verify-exact-revision","validate-evidence","logout-test-session","verify-denial"] }));
    return;
  }
  if (process.argv[2] !== "run" || process.env.AWS_VERIFICATION_LIVE_APPROVAL !== "approved-nonproduction" ||
      !process.env.AWS_VERIFICATION_MANIFEST) throw Error();
  const plan = manifest.parse(JSON.parse(await readFile(process.env.AWS_VERIFICATION_MANIFEST,"utf8")));
  const origin = new URL(plan.origin);
  if (origin.protocol !== "https:" || origin.origin !== plan.origin || origin.username || origin.password || Date.parse(plan.expiresAt) <= Date.now()) throw Error();
  let input = "";
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > 1024) throw Error();
  }
  const auth = admission.parse(JSON.parse(input));
  const headers = { Cookie: "agentcontext_session="+auth.sessionToken,"X-CSRF-Token": auth.csrfToken,Origin: origin.origin,"Content-Type": "application/json" };
  const request = (path: string,body?: unknown) => {
    if (Date.now() >= Date.parse(plan.expiresAt)) throw Error();
    return fetch(new URL(path,origin),{ headers,redirect: "error",signal: AbortSignal.timeout(75000),
      ...(body !== undefined && { method: "POST",body: JSON.stringify(body) }) });
  };
  const path = (s: string) => s.replace(":connectorId",encodeURIComponent(plan.installationId));
  const inspect = apiContract.inspectManagedAwsSetup, change = apiContract.changeManagedAwsSetup;
  const previous = await request(path(inspect.path));
  if (previous.status !== 200) throw Error();
  const setup = inspect.responses[200].parse(await previous.json()).data;
  const exact = (a: string[],b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (setup.mode !== "live" || setup.id !== plan.installationId || setup.progress !== "awaiting_verification" || setup.accountId !== plan.accountId ||
      setup.expectedRoleArn !== plan.expectedRoleArn || setup.setupRevision !== plan.expectedRevision ||
      !exact(plan.enabledRegions,setup.enabledRegions) || !exact(plan.logFunctions,setup.logFunctions)) throw Error();
  const command = { operation: "verify",expectedRevision: setup.setupRevision,operationId: plan.operationId };
  const response = await request(path(change.path),command);
  if (response.status !== 200) throw Error();
  const verified = change.responses[200].parse(await response.json()).data;
  const attempt = verified.verification, evidence = attempt?.evidence;
  if (!attempt?.activationEligible || !evidence?.identity?.incorrectExternalIdDenied || !evidence.identity.missingExternalIdDenied ||
      evidence.identity.accountId !== plan.accountId || !exact(evidence.regions.map(r => r.region),plan.enabledRegions) ||
      evidence.regions.some(r => r.discovery !== "complete" || !r.resources.length || r.probes.some(p => p.finding !== "verified"))) throw Error();
  if ((await request(apiContract.logout.path,{})).status !== 204) throw Error();
  const denial = await request(path(change.path),{ ...command,expectedRevision: verified.setupRevision });
  if (![401,403,404].includes(denial.status)) throw Error();
  console.log(JSON.stringify({ attempt: attempt.id,account: evidence.identity.accountId,roleId: evidence.identity.roleId,
    regions: evidence.regions.map(r => ({ region: r.region,functions: r.resources.length })),revokedSessionStatus: denial.status }));
}
void run().catch(() => { console.error("AWS verification acceptance did not pass"); process.exitCode = 1; });
