import { expect, it } from "vitest";
import { AuditEventDto, TraceDetailDto } from "./index";

it("rejects payload keys and validates each audit metadata value independently", () => {
  expect(TraceDetailDto.safeParse({ kind: "model-entry", modelCallId: "turn-1", ordinal: 1, prompt: "private" }).success).toBe(false);
  const event = { id: "event", organisationId: "org", workspaceId: "ws", actorId: null, action: "execution:create",
    resourceType: "execution", resourceId: "e", outcome: "success", requestId: "r", timestamp: new Date(0).toISOString() };
  for (const metadata of [{ role: "invalid" }, { selfApproval: "yes" }, { policyStage: "unknown" }, { secret: "private" }, { correlationId: "AC_CANARY_CREDENTIAL" }]) {
    expect(AuditEventDto.safeParse({ ...event, metadata }).success).toBe(false);
  }
  expect(AuditEventDto.safeParse({ ...event, metadata: { selfApproval: false, connectorShareResourceCount: 0 } }).success).toBe(true);
});
