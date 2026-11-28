import { canonicalJson, sha256, type ModelJson, type ModelMessage, type VersionedReference } from "@agentcontext/domain";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import { InvestigationInputDto, InvestigationReportDto, PublishedSearchOutputDto, type InvestigationReport } from "@agentcontext/contracts/investigation";
import { LambdaConfigOutputDto, LambdaListOutputDto, LambdaLogsOutputDto, LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";
import type { RuntimeGraphState } from "@agentcontext/contracts/graph-runtime";
import type { ToolGateway } from "@agentcontext/ports/execution";
import type { GraphRun } from "./checkpoint-saver";
import { investigationContext, investigationMessages } from "./investigation-plan";
import { toolContext } from "./tool-node";

const invalid = (): never => { throw new GraphExecutionError("INVALID_GRAPH_STATE"); };
type Evidence = InvestigationReport["evidence"][number];
async function collect(run: GraphRun, gateway: ToolGateway, messages: readonly ModelMessage[], ids: ReadonlyMap<string, string>) {
  const registry = new Map<string, Evidence>();
  const checkpoints = (await run.graphAccess()).checkpoints();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !("toolCalls" in msg)) continue;
    for (const [ordinal, call] of msg.toolCalls.entries()) {
      const occurrence = { namespace: "", nodeId: "tools", occurrence: call.modelCallId, ordinal };
      const intent = await run.toolLedger.recordedIntent(occurrence);
      const id = ids.get(call.id);
      const attempt = intent?.attempts.at(-1);
      if (!id || !intent || intent.occurrence.namespace !== occurrence.namespace || intent.occurrence.nodeId !== occurrence.nodeId ||
        intent.occurrence.occurrence !== occurrence.occurrence || intent.occurrence.ordinal !== ordinal ||
        intent.proposal?.modelCallId !== call.modelCallId || intent.status !== "succeeded" || intent.proposal?.proposalId !== call.id ||
        intent.tool.id !== call.tool.id || intent.tool.version !== call.tool.version || registry.has(id) ||
        attempt?.evidence?.effect !== "completed") return invalid();
      const linked = checkpoints.some(cp => cp.parentId === intent.checkpointId &&
        cp.invocationResults?.some(link => link.invocationId === intent.invocationId && link.attemptId === attempt.attemptId));
      if (!linked || attempt.invocationId !== intent.invocationId || intent.organisationId !== run.execution.organisationId ||
        intent.workspaceId !== run.execution.workspaceId || intent.principalId !== run.execution.principalId ||
        intent.graph.id !== run.execution.compositionSnapshot.graph.id || intent.graph.version !== run.execution.compositionSnapshot.graph.version ||
        !run.execution.compositionSnapshot.tools.some(b => b.tool.id === call.tool.id && b.tool.version === call.tool.version) ||
        await sha256(canonicalJson(call.arguments)) !== intent.argumentsHash || intent.executionId !== run.execution.id ||
        intent.simulationGeneration !== run.execution.simulationGeneration) return invalid();
      const resultRef = "tool:" + attempt.attemptId;
      const value = await gateway.retrieve(await toolContext(run), intent.invocationId, resultRef);
      const message = messages.find(m => m.role === "tool" && m.toolCallId === call.id);
      if (message?.role !== "tool" || canonicalJson(message.value) !== canonicalJson(value)) return invalid();
      const base = { id, tool: intent.tool, invocationId: intent.invocationId, attemptId: attempt.attemptId, resultRef };
      const op = operational(intent.tool, value);
      if (op && (op.observedAt !== run.execution.createdAt || op.tool.id !== call.tool.id || op.tool.version !== call.tool.version ||
        ("resource" in op && (op.resource.resourceId !== intent.resource?.id || op.resource.region !== intent.resource.region ||
          op.resource.resourceId !== call.arguments.resourceId || op.resource.region !== call.arguments.region)) ||
        ("window" in op && canonicalJson(op.window) !== canonicalJson(call.arguments.window!)) ||
        ("metric" in op && (op.metric !== call.arguments.metric || op.statistic !== call.arguments.statistic ||
          op.periodSeconds !== call.arguments.periodSeconds)))) return invalid();
      registry.set(id, {
        ...base, dataset: op?.dataset ?? null, resource: op && "resource" in op ? op.resource : null,
        window: op && "window" in op ? op.window : null
      });
    }
  }
  return [...registry.values()];
}
function operational(tool: VersionedReference, value: ModelJson) {
  switch (tool.id + "@" + tool.version) {
    case "lambda-list@2": return LambdaListOutputDto.parse(value);
    case "lambda-config@2": return LambdaConfigOutputDto.parse(value);
    case "lambda-logs@1": return LambdaLogsOutputDto.parse(value);
    case "lambda-metrics@2": return LambdaMetricsV2OutputDto.parse(value);
    case "search-published@2": PublishedSearchOutputDto.parse(value); return null;
    default: return invalid();
  }
}

export async function buildInvestigationReport(run: GraphRun, gateway: ToolGateway, state: RuntimeGraphState) {
  const input = InvestigationInputDto.parse((await run.graphAccess()).protectedInput());
  const expected = investigationMessages(input, run.execution.createdAt, run.execution.effectiveLimits);
  const actual = state.messages.flatMap(m => m.role === "user" || m.role === "system" ? [{ role: m.role, text: m.text }] : []).slice(-2);
  if (canonicalJson(actual) !== canonicalJson(expected)) return invalid();
  const c = investigationContext(state.messages), evidence = await collect(run, gateway, state.messages, c.evidenceIds);
  const report: InvestigationReport = {
    kind: "lambda-investigation", mode: "simulated-graph", version: 1, synthetic: true, id: run.execution.id + ":report", executionId: run.execution.id,
    question: c.input.question, observedAt: c.observedAt, objective: c.objective, status: "insufficient", summary: "Insufficient authorised evidence.",
    resources: c.resolved ? c.targets : [], incident: null, baseline: null, observations: [], hypotheses: [], comparisons: [],
    evidenceGaps: [], recommendations: [], evidence, citations: [], charts: []
  };
  const gap = (reason: string) => { if (!report.evidenceGaps.includes(reason)) report.evidenceGaps.push(reason); };
  const fact = (text: string, ...evidence: string[]) => report.observations.push({ text, evidence });
  if (!c.valid || c.objective === "unsupported" || !c.resolved) {
    report.status = "clarification";
    report.summary = !c.valid && c.reason === "timeframe" ? "Specify one supported lookback or consistent explicit UTC windows." : !c.valid ? "Supply aligned, comparable UTC windows ending before the observation anchor." :
      c.objective === "unsupported" ? "Specify a Lambda duration, error, throttling, telemetry, configuration or runbook question." :
        "Specify one available Lambda function and its region, or narrow the resource selection.";
    return InvestigationReportDto.parse(report);
  }
  for (const e of evidence) {
    const raw = c.values.get(e.id)!;
    if (e.tool.id === "search-published") {
      for (const citation of PublishedSearchOutputDto.parse(raw).citations) {
        const content = [citation.excerpt, ...citation.headingPath].join(" ").toLowerCase();
        if (c.targets.some(r => content.split(/[^a-z0-9_-]+/u).includes(r.name.toLowerCase()))) {
          report.citations.push({ evidence: e.id, citation });
          if (c.objective === "knowledge") fact("Published guidance from " + citation.chunkId + " reads “" + citation.excerpt + "”", e.id);
        }
      }
      if (!report.citations.length) gap("No relevant published guidance was retrieved.");
      continue;
    }
    if (!e.resource) continue;
    const name = e.resource.name;
    if (e.tool.id === "lambda-metrics") {
      const m = LambdaMetricsV2OutputDto.parse(raw), s = m.summary;
      if (e.id.startsWith("baseline")) report.baseline = m.window; else report.incident = m.window;
      const coverage = { expectedMinutes: s.expectedMinutes, observedMinutes: s.observedMinutes, complete: s.complete };
      report.charts.push({
        id: report.id + "/charts/" + e.id, type: "line", title: name + " " + m.metric + " " + m.statistic, metric: m.metric,
        statistic: m.statistic, resource: e.resource, unit: m.unit, window: m.window, periodSeconds: m.periodSeconds,
        points: m.datapoints, coverage, evidence: [e.id]
      });
      if (!s.complete) gap(name + " " + m.metric + " coverage is " + s.observedMinutes + "/" + s.expectedMinutes + " minutes.");
      if (s.value !== null) fact(name + " " + m.metric + " " + m.statistic + " was " + s.value + " " + m.unit +
        " over the observed minutes from " + m.window.start + " to " + m.window.end + ".", e.id);
      else gap(name + " has no usable " + m.metric + " statistic for this window.");
    } else if (e.tool.id === "lambda-config") {
      const snapshot = LambdaConfigOutputDto.parse(raw), cfg = snapshot.configuration;
      fact(name + " configuration at " + snapshot.observedAt + " reported " + cfg.memoryMb + " MB of memory, a " + cfg.timeoutSeconds + " s timeout and " +
        (cfg.reservedConcurrency === null ? "no reported reserved concurrency" : "reserved concurrency " + cfg.reservedConcurrency) +
        ". The runtime was " + (cfg.runtime ?? "unreported") + " and the last modification time was " + (cfg.lastModified ?? "unreported") + ".", e.id);
      if (c.objective !== "configuration" || c.input.incident || c.requestedTimeframe) {
        report.incident = c.incident;
        if (cfg.lastModified && Date.parse(cfg.lastModified) >= Date.parse(c.incident.end)) {
          fact(name + " last modification was recorded at " + cfg.lastModified + ", after the incident interval ended at " + c.incident.end + ".", e.id);
        }
        gap(name + " configuration history is unavailable. The snapshot and modification time do not establish previous values or the settings during the incident.");
      }
    } else if (e.tool.id === "lambda-logs") {
      const logs = LambdaLogsOutputDto.parse(raw);
      report.incident = logs.window;
      fact(name + " returned " + logs.events.length + " representative events across " + logs.coverage.observedMinutes + "/" +
        logs.coverage.expectedMinutes + " observed minutes. Results " + (logs.truncated ? "reached the event cap." : "fit within the event cap."), e.id);
      if (!logs.coverage.complete) gap(name + " has missing log minutes.");
      if (logs.truncated) gap(name + " has additional representative events beyond the cap.");
      for (const category of ["initialization", "application-timeout"] as const) {
        const event = logs.events.find(v => v.category === category && (category !== "initialization" || v.initializationMs !== null));
        if (event) fact(name + " recorded " + (category === "initialization" ? event.initializationMs + " ms of initialization" :
          "an application-level timeout within an invocation") + " at " + event.timestamp + " (" + event.eventId + ").", e.id);
      }
    }
  }
  for (const [i, r] of c.targets.entries()) {
    const primary = LambdaMetricsV2OutputDto.safeParse(c.values.get("incident" + i));
    const s = primary.success ? primary.data.summary : null;
    if (!s && !["configuration", "knowledge"].includes(c.objective)) gap(r.name + " primary metric was unavailable within the investigation limits.");
    if (c.objective === "duration") {
      const b = LambdaMetricsV2OutputDto.safeParse(c.values.get("baseline" + i));
      if (s?.complete && s.value !== null && b.success && b.data.summary.complete && b.data.summary.value !== null) {
        const baseline = b.data.summary.value, change = s.value - baseline;
        report.comparisons.push({
          metric: "Duration", statistic: "p95", unit: "Milliseconds", baseline, incident: s.value, change,
          percentChange: baseline > 0 && Number.isFinite(100 * (change / baseline)) ? 100 * (change / baseline) : null, evidence: ["baseline" + i, "incident" + i]
        });
        if (change > 0) {
          const events = LambdaLogsOutputDto.safeParse(c.values.get("logs" + i));
          if (events.success && events.data.events.some(e => e.category === "initialization" && e.initializationMs !== null)) {
            report.hypotheses.push({
              text: "Initialization could contribute to the elevated duration. Invocation-level timing is needed to attribute the increase.",
              evidence: ["baseline" + i, "incident" + i, "logs" + i]
            });
          }
          gap("Duration measures Lambda execution. End-user latency and root cause require correlated traces.");
        }
      } else gap("A complete comparable baseline and incident pair is unavailable.");
    }
    if (c.objective === "errors") {
      const other = LambdaMetricsV2OutputDto.safeParse(c.values.get("denominator" + i));
      if (s?.complete && other.success && other.data.summary.complete && other.data.summary.value === s.invocations &&
        other.data.summary.errors === s.errors && s.errorRate !== null) {
        fact(r.name + " had " + s.errors + " errors in " + s.invocations + " invocations (" + (100 * s.errorRate).toFixed(2) + "%).", "incident" + i, "denominator" + i);
      } else gap("The error rate needs complete, consistent counts and a positive invocation denominator.");
    }
    if (c.objective === "throttling" && s?.value) gap("Attributing observed throttles requires incident-time configuration and correlated capacity evidence.");
    if (c.objective === "throttling" && c.values.has("concurrency" + i) && c.values.has("config" + i)) {
      const limit = LambdaConfigOutputDto.parse(c.values.get("config" + i)).configuration.reservedConcurrency;
      const peak = LambdaMetricsV2OutputDto.parse(c.values.get("concurrency" + i)).summary.value;
      if (limit !== null && peak !== null) fact(r.name + " peak observed concurrency was " + peak + " during " +
        c.incident.start + " to " + c.incident.end + ". The snapshot at " + c.observedAt + " reported reserved concurrency of " + limit + ".",
        "concurrency" + i, "config" + i);
      if (s?.value && limit !== null && peak !== null && peak >= limit) report.hypotheses.push({
        text: r.name + " had a historical peak concurrency of " + peak + " compared with reserved concurrency " + limit +
          " at " + c.observedAt + ". If that limit applied during the incident, concurrency pressure could explain the observed throttles.",
        evidence: ["incident" + i, "concurrency" + i, "config" + i]
      });
    }
    if ((c.objective === "duration" || c.objective === "configuration") && !c.values.has("config" + i)) gap("Configuration evidence is unavailable.");
    if (!c.fleet && ["duration", "errors", "telemetry"].includes(c.objective) && !c.values.has("logs" + i)) gap("Supporting representative log evidence was not collected.");
  }
  if (["duration", "errors", "throttling", "telemetry"].includes(c.objective) && /\b(?:why|cause[ds]?|explain)\b/i.test(c.input.question)) {
    gap("Identifying a cause requires corroborating incident-time evidence.");
  }
  if (["duration", "knowledge"].includes(c.objective) && !report.citations.length) gap("Published runbook guidance is unavailable for this investigation.");
  if (c.fleet && c.objective === "errors") {
    const comparable = c.targets.flatMap((resource, i) => {
      const row = LambdaMetricsV2OutputDto.safeParse(c.values.get("incident" + i));
      const count = LambdaMetricsV2OutputDto.safeParse(c.values.get("denominator" + i));
      if (!row.success || !count.success || !row.data.summary.complete || !count.data.summary.complete || row.data.summary.errorRate === null ||
        count.data.summary.value !== row.data.summary.invocations || count.data.summary.errors !== row.data.summary.errors) return [];
      return [{ name: resource.name, i, rate: row.data.summary.errorRate }];
    }).sort((a, b) => b.rate - a.rate);
    if (comparable.length > 1) {
      const top = comparable.filter(item => item.rate === comparable[0]!.rate);
      fact(top.map(item => item.name).join(", ") + " had the highest observed error rate among the comparable functions (" +
        (top[0]!.rate * 100).toFixed(2) + "%).", ...comparable.flatMap(item => ["incident" + item.i, "denominator" + item.i]));
    }
    gap("Establishing elevation above normal requires a per-function historical error-rate baseline.");
  }
  const useful = report.charts.some(c => c.coverage.observedMinutes > 0 && c.points.some(p => p.value !== null)) ||
    (c.objective === "configuration" && report.observations.length > 0) || (c.objective === "knowledge" && report.citations.length > 0);
  report.status = useful ? report.evidenceGaps.length ? "partial" : "observed" : "insufficient";
  const delta = report.comparisons[0];
  report.summary = delta ? "Lambda p95 duration " + (delta.change > 0 ? "increased" : delta.change < 0 ? "decreased" : "was unchanged") +
    " from " + delta.baseline + " to " + delta.incident + " ms." : useful ? report.observations[0]?.text ?? "Published guidance is available in the cited excerpts." : report.summary;
  if (report.evidenceGaps.length) {
    const guidance = {
      duration: "Compare initialization and steady-state invocation traces across both UTC windows.",
      errors: "Inspect invocation-level error classifications and a comparable historical error rate.",
      throttling: "Correlate direct throttle counts with concurrency and account-level limits over the same period.",
      telemetry: "Verify metric emission and log coverage for missing minutes before interpreting the series.",
      configuration: "Obtain an authorised configuration snapshot for the selected function.",
      knowledge: "Request access to a relevant reviewed runbook, or ask its owner to publish one.",
      unsupported: "Specify a Lambda operational question."
    };
    report.recommendations.push(guidance[c.objective]);
  }
  return InvestigationReportDto.parse(report);
}
