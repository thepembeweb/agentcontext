import { BrowserDemoTokenProvider, createDemoRuntime, demoApprovalOperations, demoOrganisation, prepareApprovalFixture } from "@agentcontext/demo-runtime";
import type { ToolPolicyInput } from "@agentcontext/domain";
import type { ExecutionHandler } from "@agentcontext/ports/execution";

export const ws = "workspace-platform";
export const manager = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "approval-fixture" };
export const requester = { ...manager, principalId: "user-alex" };
export const current = () => true;
export const accept = { decision: "approved", reason: "reviewed", expectedRevision: 1 } as const;

const target = demoApprovalOperations.configuration.args;
const rule = demoApprovalOperations.configuration.policy;
const operations = {
  ...demoApprovalOperations,
  metricsV2: { tool: { id: "lambda-metrics", version: 2 },
    args: { ...target, metric: "Duration", statistic: "p95", window: { minutes: 15 }, periodSeconds: 300 },
    policy: { ...rule, tool: { kind: "exact", id: "lambda-metrics", version: 2 } } },
  logs: { tool: { id: "lambda-logs", version: 1 },
    args: { ...target, window: { start: "2025-12-31T23:45:00.000Z", end: "2026-01-01T00:00:00.000Z" }, limit: 5, category: "report" },
    policy: { ...rule, tool: { kind: "exact", id: "lambda-logs", version: 1 } } }
} as const;

export async function approvalFixture(options: { operation?: keyof typeof operations; policy?: Partial<ToolPolicyInput>;
  secondOwner?: boolean; principal?: string; scenario?: "knowledge-assistant" | "lambda-investigation" } = {}) {
  let time = Date.UTC(2026, 0, 1), release!: () => void, enter!: (run: Parameters<ExecutionHandler["execute"]>[0]) => void;
  const running = new Promise<Parameters<ExecutionHandler["execute"]>[0]>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const runtime = await createDemoRuntime({ clock: { now: () => new Date(time) }, tokens: new BrowserDemoTokenProvider(),
    hasher: { hash: async value => value, verify: async (value, stored) => value === stored }, executionScheduler: { schedule: () => () => {} },
    executionLeaseDurationMs: 100,
    executionHandler: { execute: async run => { enter(run); await wait; return { status: "failed" }; } } });
  const operation = operations[options.operation ?? "metrics"];
  if (options.scenario || (options.operation && options.operation !== "metrics")) await runtime.load(options.scenario ?? "lambda-investigation");
  const state = runtime.state, service = state.approvals;
  if (options.secondOwner) await state.workspaces.addMember(manager, ws, "maya@example.test", "owner");
  const policy = { ...operation.policy, ...options.policy };
  const rule = (await state.toolPolicies.save(manager, ws, policy, current)).data;
  const actor = { ...requester, principalId: options.principal ?? requester.principalId };
  const record = await state.executionService.create(actor, ws, { agentProfileId: "agent-lambda-investigator",
    ...(options.operation && options.operation !== "metrics" && { investigation: { question: "Check the checkout configuration" } }) });
  const processing = state.executionWorker.processNext();
  const run = await Promise.race([running, processing.then(() => { throw new Error("Worker did not claim execution"); })]);
  const { access, intent } = await prepareApprovalFixture(run, state.toolGateway, operation.tool, operation.args);
  const request = () => service.request(access, intent.invocationId, operation.args);
  const admit = async () => {
    const result = await run.toolLedger.admitAttempt(intent.invocationId, intent.revision);
    if (result.status !== "admitted") throw new Error("Admission failed: " + result.status);
    return result.receipt;
  };
  let replacement: Promise<unknown> | undefined;
  async function replace() {
    const next = new Promise<Parameters<ExecutionHandler["execute"]>[0]>(resolve => { enter = resolve; });
    await state.executionQueue.enqueue({ executionId: record.id, simulationGeneration: record.simulationGeneration });
    replacement = state.createExecutionWorker("approval-replacement").processNext();
    return Promise.race([next, replacement.then(() => { throw new Error("Replacement did not claim execution"); })]);
  }
  return { replace, runtime, state, service, rule, policy, run, access, intent, operation, request, admit, record, actor,
    advance: (ms: number) => { time += ms; }, finish: async () => { release(); await Promise.all([processing, replacement]); } };
}
