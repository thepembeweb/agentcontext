import { TracePageDto } from "@agentcontext/contracts";
import type { TraceEvent, TraceScope } from "@agentcontext/domain/execution";
import type { DemoRuntimeState } from "@agentcontext/demo-runtime";
import type { fixture } from "./graph-test-fixture";

export function trajectory(state: DemoRuntimeState, scope: TraceScope) {
  const events: TraceEvent[] = [];
  for (;;) {
    const page = state.traces.page(scope, events.at(-1)?.sequence ?? 0);
    if (!page) throw new Error("Trajectory unavailable");
    events.push(...page.events);
    if (!page.next) return events;
  }
}

export async function trace(f: Awaited<ReturnType<typeof fixture>>) {
  const e = f.record;
  const read = async (after?: string) => TracePageDto.parse((await f.state.executionService.tracePage(f.actor, e.workspaceId, e.id, after, () => true)).data);
  const first = await read(), events = [...first.events];
  let next = first.next;
  while (next) {
    const page = await read(next);
    events.push(...page.events);
    next = page.next;
  }
  return { ...first, events };
}
