import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Clock } from "@agentcontext/ports";

export const revocationRequest = z.object({
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  mechanism: z.enum(["trust-withdrawal","session-revocation","natural-expiry"]),
  actionAt: z.string().datetime()
}).strict();
type Request = z.output<typeof revocationRequest>;
type Outcome = "accepted" | "access-denied" | "expired-session" | "local-denied" | "inconclusive";
export interface ScopedRevocationObservation {
  readonly expiresAt: number;
  readonly expectedFunction: string;
  warm(signal: AbortSignal): Promise<Outcome>;
  cold(signal: AbortSignal): Promise<Outcome>;
}

export async function observeRevocation(request: Request,session: ScopedRevocationObservation,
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
  if (request.mechanism === "natural-expiry") await delay(session.expiresAt - startedAt + 1_000);
  for (let attempt = 0; attempt < maxAttempts && clock.now().getTime() < deadline; attempt++) {
    if (request.mechanism !== "natural-expiry" && clock.now().getTime() >= session.expiresAt) break;
    signal.throwIfAborted();
    const probe = AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(5_000,deadline-clock.now().getTime())))]);
    const warm = await session.warm(probe);
    const cold = request.mechanism === "trust-withdrawal" ? await session.cold(probe) : undefined;
    const observedAt = clock.now().getTime();
    samples.push({ observedAt,warm,...(cold !== undefined && { cold }) });
    const timely = observedAt < deadline;
    const observed = request.mechanism === "trust-withdrawal" ? cold === "access-denied" &&
      (warm === "accepted" || warm === "access-denied") && observedAt < session.expiresAt :
      request.mechanism === "session-revocation" ? warm === "access-denied" && observedAt < session.expiresAt :
        warm === "expired-session" && observedAt >= session.expiresAt;
    if (timely && observed) return { status: "observed",mechanism: request.mechanism,propagationMs: observedAt - actionAt,samples };
    if (warm === "local-denied" || cold === "local-denied" || observedAt + intervalMs >= deadline) break;
    await delay(intervalMs);
  }
  return { status: "inconclusive",mechanism: request.mechanism,samples };
}
