import type { RunPage } from "@agentcontext/contracts";
import { executionCursor } from "@agentcontext/contracts";

export type RunTrace = { sequence: number; events: RunPage["events"]; truncated: boolean; run: RunPage["run"] };
export const finished = (status: RunPage["run"]["status"]) => ["succeeded", "failed", "cancelled"].includes(status);
export function applyPage(state: RunTrace, page: RunPage): RunTrace {
  const { id, simulationGeneration } = state.run;
  if (page.run.id !== id || page.run.simulationGeneration !== simulationGeneration)
    throw new Error("Execution scope changed");
  if (page.run.revision < state.run.revision || (finished(state.run.status) && page.run.status !== state.run.status))
    return state;
  let sequence = state.sequence;
  let events = state.events;
  if (page.reset && page.floor > sequence) {
    sequence = page.floor;
    events = [];
  }
  const incoming = [];
  for (const event of page.events) {
    if (
      event.executionId !== id ||
      event.generation !== simulationGeneration ||
      event.eventId !== executionCursor(id, simulationGeneration, event.sequence)
    )
      throw new Error("Invalid event identity");
    if (event.sequence <= sequence) continue;
    if (event.sequence !== sequence + 1) throw new Error("Execution event gap");
    incoming.push(event);
    sequence++;
  }
  const combined = [...events, ...incoming];
  return {
    sequence,
    events: combined.slice(-128),
    truncated: state.truncated || page.reset || combined.length > 128,
    run: page.run.budget.revision < state.run.budget.revision ? { ...page.run, budget: state.run.budget } : page.run
  };
}
