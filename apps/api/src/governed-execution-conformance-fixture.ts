import { expect } from "vitest";
import { TraceEventDto } from "@agentcontext/contracts";
import { JiraTaskResultDto } from "@agentcontext/contracts/jira-write";

/** Run against both workflow hosts after the original approved write settles. */
export async function governedExecutionConformance(input: {
  executionId: string;
  approvalId: string;
  invocationId: string;
  events: readonly unknown[];
  readResult(): Promise<unknown>;
  effect: { issueId: string };
}) {
  const { approvalId,invocationId } = input;
  const events = TraceEventDto.array().parse(input.events);
  expect(events.map(e => e.sequence)).toEqual(events.map((_,i) => i+1));
  const details = events.map(e => e.detail);
  const approval = details.filter(e => e.kind === "approval" && e.approvalId === approvalId);
  expect(approval).toEqual(["pending","approved","consumed"].map((status,i) =>
    expect.objectContaining({ status,invocationId,revision: i+1,attemptId: i === 2 ? invocationId+":a1" : null })));
  expect(details.filter(e => e.kind === "invocation" && e.invocationId === invocationId)).toHaveLength(1);
  const reservations = details.filter(e => e.kind === "model-reservation").map(e => e.modelCallId);
  const settlements = details.filter(e => e.kind === "model-settlement").map(e => e.modelCallId);
  expect(reservations.length).toBeGreaterThan(0);
  expect(settlements.sort()).toEqual(reservations.sort());
  const result = JiraTaskResultDto.parse(await input.readResult());
  expect(result.executionId).toBe(input.executionId);
  expect(result.issue.issueId).toBe(input.effect.issueId);
  expect(await input.readResult()).toEqual(result);
}
