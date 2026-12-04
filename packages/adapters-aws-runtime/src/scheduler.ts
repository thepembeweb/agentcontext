import { CreateScheduleCommand, DeleteScheduleCommand, GetScheduleCommand, ListSchedulesCommand, SchedulerClient, UpdateScheduleCommand,
  type CreateScheduleCommandInput } from "@aws-sdk/client-scheduler";
import { createHash } from "node:crypto";
import { DesiredScheduleDto, ScheduledWakeupDto, TriggerIdDto } from "@agentcontext/contracts";
import { z } from "zod";

const settings = z.object({
  deployment: TriggerIdDto, group: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u),
  targetArn: z.string().regex(/^arn:aws:(?:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?|sqs:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,80})$/u),
  roleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9/+=,.@_-]+$/u),
  deadLetterArn: z.string().regex(/^arn:aws:sqs:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/u).optional()
}).strict();
export type DesiredSchedule = z.infer<typeof DesiredScheduleDto>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = (e: unknown) => e instanceof Error && e.name === "ResourceNotFoundException";

export class EventBridgeSchedules {
  readonly config: Readonly<z.infer<typeof settings>>;
  private readonly client: SchedulerClient;
  constructor(raw: z.input<typeof settings>, client?: SchedulerClient) {
    this.config = Object.freeze(settings.parse(raw));
    const [, , , region, account] = this.config.targetArn.split(":");
    if (region !== this.config.region || account !== this.config.roleArn.split(":")[4] ||
        (this.config.deadLetterArn && !this.config.deadLetterArn.startsWith("arn:aws:sqs:" + region + ":" + account + ":")))
      throw Error("Invalid schedule target configuration");
    this.client = client ?? new SchedulerClient({ region, maxAttempts: 2, ignoreConfiguredEndpointUrls: true });
  }
  close() { this.client.destroy(); }

  async reconcile(input: DesiredSchedule) {
    const row = DesiredScheduleDto.parse(input);
    const { deployment, group, roleArn, targetArn, deadLetterArn } = this.config;
    const identity = hash([deployment, row.organisationId, row.workspaceId, row.generation, row.id]);
    const key = { GroupName: group, Name: this.prefix() + identity.slice(0, 40) };
    const owner = "AgentContext " + identity;
    const options = () => ({ abortSignal: AbortSignal.timeout(10000) });
    try {
      const observed = await this.client.send(new GetScheduleCommand(key), options()).catch((e: unknown) => {
        if (!missing(e)) throw e;
        return null;
      });
      if (observed && observed.Description !== owner) throw Error("Schedule identity collision");
      const schedule = row.schedule;
      if (row.state === "absent" || schedule.kind === "webhook") {
        if (observed) await this.client.send(new DeleteScheduleCommand(key), options()).catch((e: unknown) => { if (!missing(e)) throw e; });
        return { name: key.Name, state: "absent" as const, revision: row.revision };
      }
      let expression: string, timezone = "UTC";
      if (schedule.kind === "calendar") {
        const [hour, minute] = schedule.localTime.split(":").map(Number);
        const weekday = schedule.weekday === undefined ? "*" : schedule.weekday === "weekdays" ? "MON-FRI" : schedule.weekday + 1;
        expression = "cron(" + [minute, hour, "?", "*", weekday, "*"].join(" ") + ")";
        timezone = schedule.timeZone;
      } else if (schedule.kind === "interval") {
        if (!row.firstDue) throw Error("Missing interval anchor");
        expression = "rate(" + schedule.minutes + " minutes)";
      } else expression = "at(" + new Date(schedule.at).toISOString().slice(0, 19) + ")";
      const target = { Arn: targetArn, RoleArn: roleArn, Input: JSON.stringify({
        organisationId: row.organisationId, workspaceId: row.workspaceId, triggerId: row.id, generation: row.generation,
        version: row.version, scheduleRevision: row.revision, dueAt: "<aws.scheduler.scheduled-time>"
      }), RetryPolicy: { MaximumRetryAttempts: 3, MaximumEventAgeInSeconds: 3600 },
      ...(deadLetterArn && { DeadLetterConfig: { Arn: deadLetterArn } }) };
      const definition: CreateScheduleCommandInput = { ...key, Description: owner, ScheduleExpression: expression,
        ScheduleExpressionTimezone: timezone, State: row.state === "enabled" ? "ENABLED" : "DISABLED",
        FlexibleTimeWindow: { Mode: "OFF" }, Target: target, ActionAfterCompletion: "NONE",
        ...(schedule.kind === "interval" && row.firstDue && { StartDate: new Date(row.firstDue) }) };
      if (!observed) await this.client.send(new CreateScheduleCommand(definition), options());
      else if (observed.State !== definition.State || observed.ScheduleExpression !== expression ||
          observed.ScheduleExpressionTimezone !== timezone || observed.StartDate?.getTime() !== definition.StartDate?.getTime() ||
          observed.EndDate || observed.FlexibleTimeWindow?.Mode !== "OFF" || observed.ActionAfterCompletion !== "NONE" ||
          observed.Target?.Arn !== target.Arn || observed.Target.RoleArn !== roleArn || observed.Target.Input !== target.Input ||
          observed.Target.RetryPolicy?.MaximumRetryAttempts !== target.RetryPolicy.MaximumRetryAttempts ||
          observed.Target.RetryPolicy?.MaximumEventAgeInSeconds !== target.RetryPolicy.MaximumEventAgeInSeconds ||
          observed.Target.DeadLetterConfig?.Arn !== deadLetterArn)
        await this.client.send(new UpdateScheduleCommand(definition), options());
      return { name: key.Name, state: row.state, revision: row.revision };
    } catch { throw Error("Schedule reconciliation failed"); }
  }

  private prefix() { return "ac-" + hash(this.config.deployment).slice(0,16) + "-"; }
  /** Report discrepancies. Inventory never deletes a schedule or admits an execution. */
  async inspectInventory(expected: (identity: { organisationId: string; workspaceId: string; id: string }) =>
    Promise<DesiredSchedule | null>, cursor?: string, limit = 16) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32 || (cursor && cursor.length > 2048)) throw Error("Invalid inventory page");
    const options = () => ({ abortSignal: AbortSignal.timeout(10000) });
    const page = await this.client.send(new ListSchedulesCommand({ GroupName: this.config.group,NamePrefix: this.prefix(),
      MaxResults: limit,...(cursor && { NextToken: cursor }) }),options());
    const findings: { name: string; reason: "orphan" | "stale" | "unrecognized" }[] = [];
    for (const entry of page.Schedules ?? []) {
      const name = entry.Name;
      if (!name || !name.startsWith(this.prefix())) continue;
      const actual = await this.client.send(new GetScheduleCommand({ GroupName: this.config.group,Name: name }),options())
        .catch((error: unknown) => { if (!missing(error)) throw Error("Schedule inventory unavailable"); return null; });
      if (!actual) continue;
      let payload: unknown;
      try { payload = JSON.parse(actual.Target?.Input ?? "null"); } catch { payload = null; }
      const decoded = ScheduledWakeupDto.extend({ dueAt: z.literal("<aws.scheduler.scheduled-time>") }).safeParse(payload);
      if (!decoded.success) { findings.push({ name,reason: "unrecognized" }); continue; }
      const { organisationId,workspaceId,generation,triggerId: id,version,scheduleRevision } = decoded.data;
      const identity = hash([this.config.deployment,organisationId,workspaceId,generation,id]);
      if (actual.Description !== "AgentContext " + identity || name !== this.prefix() + identity.slice(0,40)) {
        findings.push({ name,reason: "unrecognized" }); continue;
      }
      const row = await expected({ organisationId,workspaceId,id });
      if (!row || row.state === "absent") findings.push({ name,reason: "orphan" });
      else if (row.generation !== generation || row.version !== version || row.revision !== scheduleRevision ||
          actual.State !== (row.state === "enabled" ? "ENABLED" : "DISABLED")) findings.push({ name,reason: "stale" });
    }
    return { findings,next: page.NextToken ?? null };
  }
}
