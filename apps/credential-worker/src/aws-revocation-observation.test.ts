import { describe, expect, it, vi } from "vitest";
import { authorizeRevocation, observeRevocation, scopedRevocationRequest, type ScopedRevocationObservation } from "./aws-revocation-observation";

const epoch = Date.parse("2026-08-13T10:00:00.000Z");
function fixture(mechanism: "trust-withdrawal" | "session-revocation" | "natural-expiry") {
  let now = epoch;
  const clock = { now: () => new Date(now) };
  const pause = (async (ms: number) => { now += ms; }) as typeof import("node:timers/promises").setTimeout;
  const warm = vi.fn<ScopedRevocationObservation["warm"]>().mockResolvedValue("accepted");
  const cold = vi.fn<ScopedRevocationObservation["cold"]>().mockResolvedValue("accepted");
  const session = { expiresAt: epoch + 900_000,expectedFunction: "fixture",warm,cold };
  const observe = () => observeRevocation({ scopeDigest: "a".repeat(64),mechanism,actionAt: clock.now().toISOString() },
    session,clock,epoch+1_200_000,3,5_000,new AbortController().signal,pause);
  return { warm,cold,observe };
}
describe("independent upstream observations",() => {
  it("admits only the operator action associated with the original session and approval",() => {
    const scopeDigest = "a".repeat(64), sessionDigest = "b".repeat(64);
    const request = scopedRevocationRequest.parse({ schemaVersion: 1,scopeDigest,campaignId: "campaign",approvalId: "approval",
      runId: "observation",observationId: "one",operatorAction: "ticket",baselineAttemptId: "baseline",sessionDigest,
      actionEvidenceDigest: "c".repeat(64),mechanism: "trust-withdrawal",actionAt: new Date(epoch).toISOString() });
    const grant = { phase: "revocation" as const,category: "trust-change" as const,operator: "operator",
      reference: "ticket",deploymentId: "deployment",campaignId: request.campaignId,approvalId: request.approvalId,runId: request.runId,
      maximumProviderRequests: 12,maximumDurationSeconds: 60,allocationDigest: "d".repeat(64),deploymentDigest: "e".repeat(64),
      approvedAt: epoch-10_000,expiresAt: epoch+50_000,scopeDigest,observation: {
        id: "one",operatorAction: "ticket",mechanism: "trust-withdrawal" as const,maximumAttempts: 4,intervalSeconds: 5 } };
    const session = { baselineAttemptId: request.baselineAttemptId,sessionDigest,expiresAt: epoch+90_000 };
    const verify = (value = request,now = epoch+1_000) => authorizeRevocation(value,grant,session,epoch-1_000,now);
    expect(verify()).toEqual(grant.observation);
    for (const patch of [{ approvalId: "other" },{ campaignId: "other" },{ runId: "other" },{ operatorAction: "other" },
      { mechanism: "natural-expiry" as const },{ baselineAttemptId: "other" },{ sessionDigest: "f".repeat(64) },
      { actionAt: new Date(epoch-1_001).toISOString() }]) expect(() => verify({ ...request,...patch })).toThrow();
    expect(() => verify(request,grant.expiresAt)).toThrow();
  });
  it("does not retry a cold acquisition whose outcome is ambiguous",async () => {
    const f = fixture("trust-withdrawal");
    f.cold.mockResolvedValue("inconclusive");
    expect(await f.observe()).toMatchObject({ status: "inconclusive",samples: [{ warm: "accepted",cold: "inconclusive" }] });
    expect(f.cold).toHaveBeenCalledOnce();
  });
  it("retains a still-working warm session when trust removal denies new issuance",async () => {
    const f = fixture("trust-withdrawal");
    f.cold.mockResolvedValueOnce("accepted").mockResolvedValue("access-denied");
    expect(await f.observe()).toMatchObject({ status: "observed",propagationMs: 5_000,
      samples: [{ warm: "accepted",cold: "accepted" },{ warm: "accepted",cold: "access-denied" }] });
  });
  it("shows denial for the original session and makes no new issuance after explicit deny",async () => {
    const f = fixture("session-revocation");
    f.warm.mockResolvedValue("access-denied");
    expect(await f.observe()).toMatchObject({ status: "observed",samples: [{ warm: "access-denied" }] });
    expect(f.cold).not.toHaveBeenCalled();
  });
  it("does not mistake local custody loss or an unexpected response for AWS revocation",async () => {
    const f = fixture("session-revocation");
    f.warm.mockResolvedValue("local-denied");
    expect(await f.observe()).toMatchObject({ status: "inconclusive",samples: [{ warm: "local-denied" }] });
    expect(f.cold).not.toHaveBeenCalled();
  });
  it("waits for expiration and requires an expiry response from AWS",async () => {
    const f = fixture("natural-expiry");
    f.warm.mockResolvedValue("expired-session");
    expect(await f.observe()).toMatchObject({ status: "observed",samples: [{ warm: "expired-session",observedAt: epoch+901_000 }] });
  });
});
