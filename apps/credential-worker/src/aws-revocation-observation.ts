import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Clock } from "@agentcontext/ports";
import type { AcceptanceAuthorization } from "./aws-acceptance-plan";

export const revocationRequest = z.object({
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  mechanism: z.enum(["trust-withdrawal","session-revocation","natural-expiry"]),
  actionAt: TimestampDto
}).strict();
const reference = z.string().min(1).max(128);
export const scopedRevocationRequest = revocationRequest.extend({
  schemaVersion: z.literal(1),campaignId: reference,approvalId: reference,runId: reference,
  observationId: reference,operatorAction: reference,baselineAttemptId: reference,
  sessionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  actionEvidenceDigest: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict();
type Request = z.output<typeof revocationRequest>;
type Outcome = "accepted" | "access-denied" | "expired-session" | "local-denied" | "inconclusive";
export interface ScopedRevocationObservation {
  readonly expiresAt: number;
  readonly expectedFunction: string;
  readonly baselineAttemptId: string;
  readonly sessionDigest: string;
  warm(signal: AbortSignal): Promise<Outcome>;
  cold(signal: AbortSignal): Promise<Outcome>;
}

export function authorizeRevocation(request: z.output<typeof scopedRevocationRequest>,grant: AcceptanceAuthorization,
  session: Pick<ScopedRevocationObservation,"baselineAttemptId" | "sessionDigest" | "expiresAt">,capturedAt: number,now: number) {
  const limits = grant.observation, actionAt = Date.parse(request.actionAt);
  const category = request.mechanism === "trust-withdrawal" ? "trust-change" :
    request.mechanism === "session-revocation" ? "session-revocation" : "read-only";
  if (!limits || grant.phase !== "revocation" || grant.category !== category ||
      request.runId !== grant.runId || request.campaignId !== grant.campaignId || request.approvalId !== grant.approvalId ||
      request.scopeDigest !== grant.scopeDigest || request.observationId !== limits.id || request.operatorAction !== limits.operatorAction ||
      request.mechanism !== limits.mechanism || request.baselineAttemptId !== session.baselineAttemptId ||
      request.sessionDigest !== session.sessionDigest || actionAt < Math.max(capturedAt,grant.approvedAt) ||
      actionAt >= session.expiresAt || actionAt > now || now >= grant.expiresAt) throw new Error("Observation authorization mismatch");
  return limits;
}

export async function observeRevocation(request: Request,session: Pick<ScopedRevocationObservation,"expiresAt" | "warm" | "cold">,
  clock: Clock,deadline: number,maxAttempts: number,intervalMs: number,signal: AbortSignal,
  pause: typeof wait = wait) {
  const actionAt = Date.parse(request.actionAt);
  const startedAt = clock.now().getTime();
  if (actionAt > startedAt || actionAt >= session.expiresAt || startedAt >= deadline ||
      (request.mechanism === "natural-expiry" && deadline <= session.expiresAt)) throw new Error("Revocation observation outside approved window");
  const samples: { observedAt: number; warm: Outcome; cold?: Outcome }[] = [];
  const delay = async (duration: number) => {
    if (duration > 0 && clock.now().getTime() + duration < deadline) await pause(duration,undefined,{ signal });
  };
  if (request.mechanism === "natural-expiry") {
    await delay(session.expiresAt - startedAt + 1_000);
    if (clock.now().getTime() < session.expiresAt)
      return { status: "inconclusive",mechanism: request.mechanism,samples };
  }
  for (let attempt = 0; attempt < maxAttempts && clock.now().getTime() < deadline; attempt++) {
    if (request.mechanism !== "natural-expiry" && clock.now().getTime() >= session.expiresAt) break;
    signal.throwIfAborted();
    const probe = AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(5_000,deadline-clock.now().getTime())))]);
    const warm = await session.warm(probe);
    const cold = request.mechanism === "trust-withdrawal" && (warm === "accepted" || warm === "access-denied") ?
      await session.cold(probe) : undefined;
    const observedAt = clock.now().getTime();
    samples.push({ observedAt,warm,...(cold !== undefined && { cold }) });
    const timely = observedAt < deadline;
    const observed = request.mechanism === "trust-withdrawal" ? cold === "access-denied" &&
      (warm === "accepted" || warm === "access-denied") && observedAt < session.expiresAt :
      request.mechanism === "session-revocation" ? warm === "access-denied" && observedAt < session.expiresAt :
        warm === "expired-session" && observedAt >= session.expiresAt;
    if (timely && observed) return { status: "observed",mechanism: request.mechanism,propagationMs: observedAt - actionAt,samples };
    if (warm === "local-denied" || cold === "local-denied" || cold === "inconclusive" || observedAt + intervalMs >= deadline) break;
    await delay(intervalMs);
  }
  return { status: "inconclusive",mechanism: request.mechanism,samples };
}
