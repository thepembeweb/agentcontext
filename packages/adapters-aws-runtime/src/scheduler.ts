import { CreateScheduleCommand, DeleteScheduleCommand, GetScheduleCommand, ListSchedulesCommand, SchedulerClient, UpdateScheduleCommand,
  type GetScheduleCommandOutput, type CreateScheduleCommandInput } from "@aws-sdk/client-scheduler";
import { createHash } from "node:crypto";
import { DesiredScheduleDto, ScheduleIntentDto, ScheduledWakeupDto, TriggerIdDto } from "@agentcontext/contracts";
import { z } from "zod";

const settings = z.object({
  deployment: TriggerIdDto, group: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u),
  targetArn: z.string().regex(/^arn:aws:(?:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?|sqs:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,80})$/u),
  roleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9/+=,.@_-]+$/u),
  deadLetterArn: z.string().regex(/^arn:aws:sqs:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/u).optional()
}).strict();
export type DesiredSchedule = z.infer<typeof DesiredScheduleDto>;
type ScheduleIntent = z.infer<typeof ScheduleIntentDto>;
const wakeup = ScheduledWakeupDto.extend({ dueAt: z.literal("<aws.scheduler.scheduled-time>") });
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

  private ownedWakeup(actual: GetScheduleCommandOutput, name: string) {
    const { deployment, group, targetArn, roleArn, region } = this.config;
    const account = roleArn.split(":")[4];
    if (actual.Name !== name || actual.GroupName !== group ||
        actual.Arn !== "arn:aws:scheduler:" + region + ":" + account + ":schedule/" + group + "/" + name ||
        actual.Target?.Arn !== targetArn || actual.Target.RoleArn !== roleArn) return null;
    let input: unknown;
    try { input = JSON.parse(actual.Target.Input ?? "null"); } catch { return null; }
    const parsed = wakeup.safeParse(input);
    if (!parsed.success) return null;
    const { organisationId, workspaceId, generation, triggerId } = parsed.data;
    const identity = hash([deployment, organisationId, workspaceId, generation, triggerId]);
    return actual.Description === "AgentContext " + identity && name === this.prefix() + identity.slice(0, 40)
      ? parsed.data : null;
  }

  async reconcile(input: ScheduleIntent) {
    const row = ScheduleIntentDto.parse(input);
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
      if (observed) {
        const owned = this.ownedWakeup(observed, key.Name);
        if (!owned || owned.organisationId !== row.organisationId || owned.workspaceId !== row.workspaceId ||
            owned.generation !== row.generation || owned.triggerId !== row.id) throw Error("Unverified schedule identity");
      }
      if (row.state === "absent" || row.schedule.kind === "webhook") {
        if (observed) await this.client.send(new DeleteScheduleCommand(key), options()).catch((e: unknown) => { if (!missing(e)) throw e; });
        return { name: key.Name, state: "absent" as const, revision: row.revision, changed: observed !== null };
      }
      const schedule = row.schedule;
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
    Promise<ScheduleIntent | null>, cursor?: string, limit = 16) {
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
      const owned = this.ownedWakeup(actual, name);
      if (!owned) { findings.push({ name, reason: "unrecognized" }); continue; }
      const { organisationId, workspaceId, generation, triggerId: id, version, scheduleRevision } = owned;
      const row = await expected({ organisationId,workspaceId,id });
      if (!row || row.state === "absent") findings.push({ name,reason: "orphan" });
      else if (row.generation !== generation || row.version !== version || row.revision !== scheduleRevision ||
          actual.State !== (row.state === "enabled" ? "ENABLED" : "DISABLED")) findings.push({ name,reason: "stale" });
    }
    return { findings,next: page.NextToken ?? null };
  }
}
