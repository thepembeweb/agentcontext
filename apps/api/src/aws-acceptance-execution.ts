import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { IamState, MongoInfrastructure, PersistenceError, fingerprint, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { ExecutionQueueMessageDto } from "@agentcontext/contracts/execution";
import { InvestigationInputDto, InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { acceptancePlan, authenticatedMongoUri, planDigest, readAcceptanceFile, validateLiveApproval, validateScopedApproval } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { lambdaSdkDataset } from "@agentcontext/domain";
import { z } from "zod";
import { controlledLambdaProfile, openControlledLambdaGraph } from "./aws-controlled-graph";
import { fenceCurrentPermission } from "./current-iam";
import { credentialActor, credentialSessionProof } from "@agentcontext/credential-worker/session";
import { probeOrdinaryAwsIsolation } from "./aws-acceptance-isolation";

const clock = { now: () => new Date() };
const ids = { next: (kind: string) => kind + "-" + randomUUID() };
const denied = (): never => { throw new PersistenceError("not_found"); };

async function main() {
  const [mode,input,...extra] = process.argv.slice(2);
  const { AWS_ACCEPTANCE_PLAN_FILE, AWS_ACCEPTANCE_APPROVAL_FILE, AWS_ACCEPTANCE_CHANNEL_FILE,
    AWS_ACCEPTANCE_SOCKET, AWS_ACCEPTANCE_SESSION_FILE, AWS_ACCEPTANCE_CANDIDATE_SHA,MONGODB_URI } = process.env;
  if (!mode || !["isolation","prepare","preflight","execute","resume","report"].includes(mode) || extra.length ||
      !AWS_ACCEPTANCE_PLAN_FILE || !AWS_ACCEPTANCE_APPROVAL_FILE || !AWS_ACCEPTANCE_CHANNEL_FILE ||
      !AWS_ACCEPTANCE_SOCKET || !MONGODB_URI) return denied();
  const plan = acceptancePlan.parse(await readAcceptanceFile(AWS_ACCEPTANCE_PLAN_FILE));
  const approval = await readAcceptanceFile(AWS_ACCEPTANCE_APPROVAL_FILE);
  if (AWS_ACCEPTANCE_CANDIDATE_SHA !== plan.candidateSha) return denied();
  const scopeDigest = planDigest(plan);
  const uri = authenticatedMongoUri(MONGODB_URI);
  if (mode === "isolation") {
    validateScopedApproval(approval,plan,"deployment",clock.now().getTime());
    if (input) return denied();
    const runtime = await MongoInfrastructure.open({ uri,database: plan.database,environment: "production" });
    try { return { scopeDigest,...await probeOrdinaryAwsIsolation(runtime,AWS_ACCEPTANCE_SOCKET) }; }
    finally { await runtime.close(); }
  }
  const grant = validateLiveApproval(approval,plan,mode === "prepare" ? "deployment" : "read-only",clock.now().getTime());
  const token = (await readFile(AWS_ACCEPTANCE_CHANNEL_FILE,"utf8")).trim();
  if (!/^[a-f0-9]{64}$/u.test(token) || !AWS_ACCEPTANCE_SESSION_FILE) return denied();
  const session = credentialSessionProof.parse(await readAcceptanceFile(AWS_ACCEPTANCE_SESSION_FILE));
  const runtime = await MongoInfrastructure.open({ uri,database: plan.database,environment: "production" });
  try {
    await verifyFoundation(runtime.db);
    const { organisationId,workspaceId } = plan;
    const scope = { organisationId,workspaceId };
    const actor = await credentialActor(runtime,clock,organisationId,workspaceId,session);
    const generation = await runtime.transaction("aws-acceptance-workspace",async tx => {
      const state = new IamState(tx,organisationId);
      const workspace = await state.one("workspace_modes",{ workspaceId,status: "active",mode: "managed" });
      return workspace?.generation ?? denied();
    });
    if (mode === "prepare" || mode === "preflight") {
      if (input) return denied();
      const { profile,version,archetype,tools } = controlledLambdaProfile(plan,actor,clock);
      await runtime.transaction("aws-acceptance-composition",async tx => {
        const state = new IamState(tx,organisationId);
        const connector = await state.one("connector_activations",{ workspaceId,id: plan.connectorId,status: "active",mode: "managed" });
        const share = await state.one("connector_shares",{ workspaceId,connectorId: plan.connectorId,status: "active" });
        const liveCredential = await state.one("connector_credentials",{ "binding.workspaceId": null,"binding.connectorId": plan.connectorId,revokedAt: null });
        const setup = await state.one("aws_connector_setups",{ id: plan.connectorId });
        if (!connector || !share || !liveCredential?.activeVersion || !setup || setup.data.mode !== "live" ||
            setup.data.expectedRoleArn !== plan.customerRoleArn || setup.trustedPrincipal !== plan.workloadPrincipal ||
            setup.data.enabledRegions.length !== 1 || setup.data.enabledRegions[0] !== plan.region ||
            share.targets?.some(target => target.region !== plan.region || !plan.approvedFunctions.includes(target.providerResourceId)) ||
            plan.approvedFunctions.some(providerResourceId => tools.some(tool => !share.targets?.some(target =>
              target.region === plan.region && target.providerResourceId === providerResourceId &&
              target.capability === tool.connectorRequirement!.capabilities[0])))) return denied();
        const old = await state.one("profile_bindings",{ workspaceId,id: profile.id });
        if (mode === "preflight") {
          await fenceCurrentPermission(tx,actor,"agent:execute",async () => ({ scope: { resource: { type: "agent",id: profile.id,workspaceId } },value: null }),clock);
          if (!old || old.value.currentVersionId !== version.id) return denied();
          const existing = await state.one("profile_versions",{ workspaceId,"value.id": version.id });
          if (!existing || fingerprint(existing.value.connectorBindings) !== fingerprint(version.connectorBindings)) return denied();
          return;
        }
        const { pin } = await fenceCurrentPermission(tx,actor,"agent:execute",async () => ({
          scope: { resource: { type: "agent",id: profile.id,workspaceId } },value: null
        }),clock,[{ action: "workspace:update" },{ action: "agent:create" }]);
        if (pin.role !== "owner" || old) return denied();
        const row = { schemaVersion: 1,...scope };
        await state.insert("profile_bindings",{ ...row,id: profile.id,revision: 1,value: profile });
        await state.insert("profile_versions",{ ...row,value: version });
        await state.insert("exec_definitions",{ ...row,kind: "archetype",value: archetype });
        for (const value of tools) await state.insert("exec_definitions",{ ...row,kind: "tool",value });
      });
      return { mode,scopeDigest,deploymentId: plan.deploymentId,generation,candidate: plan.candidateSha };
    }
    if (!input) return denied();
    const host = await openControlledLambdaGraph(runtime,plan,actor,generation,
      { scopeDigest,socketPath: AWS_ACCEPTANCE_SOCKET,token },grant.enrollmentDigest,clock,ids);
    const started = performance.now();
    let executionId: string;
    if (mode === "execute") {
      const request = InvestigationInputDto.extend({ resource: z.string(),region: InvestigationInputDto.shape.region.unwrap() }).strict()
        .parse(await readAcceptanceFile(input));
      if (request.region !== plan.region || !plan.approvedFunctions.includes(request.resource)) return denied();
      executionId = (await host.admit({ agentProfileId: host.profile.id,investigation: request })).id;
    } else executionId = ExecutionQueueMessageDto.shape.executionId.parse(input);
    if (mode !== "report") {
      const remaining = grant.expiresAt - clock.now().getTime();
      if (remaining < 1) return denied();
      await host.run(executionId,ids.next("aws-acceptance"),60_000,AbortSignal.timeout(remaining));
    }
    const execution = await host.store.findById(executionId);
    if (execution.status !== "succeeded") return { executionId,scopeDigest,status: execution.status,mode: "controlled-live",model: "scripted" };
    const graphMilliseconds = mode === "report" ? null : performance.now() - started;
    const disclosureStarted = performance.now();
    const report = InvestigationReportDto.parse(await host.store.content(executionId,"result"));
    const evidence = await host.store.withExecution(executionId,"result",async ({ tx,scope }) => {
      if (!report.evidence.length || report.evidence.some(item => item.dataset !== lambdaSdkDataset)) return denied();
      const observations = [];
      for (const item of report.evidence) {
        const op = lambdaToolOperation(item.tool);
        const row = await tx.collection("exec_evidence").findOne({ ...scope,invocationId: item.invocationId,ref: item.resultRef });
        if (!op || !row) return denied();
        const value = lambdaToolContracts[op].output.parse(row.value);
        if (value.synthetic || value.dataset !== lambdaSdkDataset) return denied();
        observations.push({ operation: op,digest: fingerprint(value) });
      }
      return observations;
    });
    return { mode: "controlled-live",model: "scripted",scopeDigest,candidate: plan.candidateSha,executionId,status: execution.status,
      graphMilliseconds,disclosureMilliseconds: performance.now()-disclosureStarted,reportStatus: report.status,reportDigest: fingerprint(report),charts: report.charts.length,observations: report.observations.length,evidence };
  } finally { await runtime.close(); }
}

void main().then(result => {
  console.log(JSON.stringify(result));
  if (("status" in result && result.status !== "succeeded") || ("observed" in result && !result.observed)) process.exitCode = 1;
}).catch(() => { console.error("Controlled AWS acceptance execution rejected or unavailable"); process.exitCode = 1; });
