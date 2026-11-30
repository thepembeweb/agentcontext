import { z } from "zod";
import { awsRegions, lambdaResource, lambdaResourcePattern, lambdaScoutSignals, validLambdaMonitoring } from "@agentcontext/domain";
import { LambdaPeriodDto, LambdaWindowDto } from "./lambda-tools";
import { ToolInvocationResultLinkDto } from "./execution-recovery";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const revision = z.number().int().positive().safe();
const config = z.object({ signal: z.enum(lambdaScoutSignals), lookbackMinutes: z.number().int().positive().max(120),
  periodSeconds: LambdaPeriodDto }).strict();
export const LambdaMonitoringDto = config.refine(validLambdaMonitoring);
export const LambdaMonitoringInputDto = config.extend({ scoutId: id, scoutVersion: revision, triggerId: id,
  triggerVersion: revision, occurrenceId: id, window: LambdaWindowDto, target: z.object({
    connectorId: id, resourceId: z.string().regex(lambdaResourcePattern), region: z.enum(awsRegions)
  }).strict().refine(t => !!lambdaResource(t.resourceId, t.region)) }).strict().refine(m =>
    validLambdaMonitoring(m) && Date.parse(m.window.end) - Date.parse(m.window.start) === m.lookbackMinutes * 60000 &&
    Date.parse(m.window.start) % (m.periodSeconds * 1000) === 0);
export const LambdaMonitoringResultDto = z.object({ kind: z.literal("lambda-monitoring"), executionId: id,
  input: LambdaMonitoringInputDto, evidence: ToolInvocationResultLinkDto.extend({ resultRef: z.string().min(1).max(160) }).strict() }).strict();

export type LambdaMonitoringResult = z.infer<typeof LambdaMonitoringResultDto>;

export { lambdaScoutProfile, lambdaScoutSignals, lambdaSignal, validLambdaMonitoring, type LambdaMonitoring, type ScoutPolicy } from "@agentcontext/domain";
