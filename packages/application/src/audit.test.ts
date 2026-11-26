import { describe, expect, it } from "vitest";
import { DeterministicClock, InMemoryAuditEventRepository, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import { AuditService } from "./audit";

describe("audit service", () => {
  it("only records approved metadata and isolates stored events", async () => {
    const repository = new InMemoryAuditEventRepository();
    const service = new AuditService(repository, new DeterministicClock(), new SequentialIdGenerator());
    const metadata = { role: "viewer" as const, password: "synthetic-secret", token: "synthetic-token" };
    await service.record({
      organisationId: "org", workspaceId: "workspace", actorId: "owner", action: "membership:add",
      resourceType: "membership", resourceId: "member", outcome: "success", requestId: "request", metadata
    });
    const events = await repository.listByOrganisation("org");
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toEqual({ role: "viewer" });
    expect(JSON.stringify(events)).not.toContain("synthetic-secret");
    expect(JSON.stringify(events)).not.toContain("synthetic-token");
    if (events[0]) events[0].metadata.role = "changed";
    expect((await repository.listByOrganisation("org"))[0]?.metadata.role).toBe("viewer");
    expect(await repository.listByOrganisation("other")).toEqual([]);
  });

  it("rejects events without a correlation identifier", async () => {
    const service = new AuditService(new InMemoryAuditEventRepository(), new DeterministicClock(), new SequentialIdGenerator());
    await expect(service.record({
      organisationId: "org", workspaceId: null, actorId: null, action: "login",
      resourceType: "authentication", resourceId: null, outcome: "failure", requestId: ""
    })).rejects.toThrow("Audit context is required");
  });
});
