import { useSyncExternalStore } from "react";
import type { ManualRun, RunContext } from "./run-model";

type Admission = { organisation: string; context: RunContext };
type Cursor = { view: "Tests" | "Journeys"; id: string; step: number };

type LocalRun = {
  run: ManualRun;
  visible: ManualRun;
  scope: string;
  participant: string;
  cursor?: Cursor;
};

let active: LocalRun | undefined;
const listeners = new Set<() => void>();
const scope = ({ organisation, context }: Admission) => JSON.stringify([organisation, context.mode, context.profile, context.version]);

function project(run: ManualRun, actor: string): ManualRun {
  const attempts = Object.fromEntries(Object.entries(run.attempts).map(([key, history]) => [key,
    history?.map(attempt => attempt.context.actor !== actor && (attempt.notes || attempt.defect)
      ? { ...attempt, notes: "", defect: "", privateNotes: true as const } : attempt)
  ]));
  return { ...run, attempts };
}

function publish(next: LocalRun | undefined) {
  active = next;
  for (const listener of listeners) listener();
}

export function currentRun(admission: Admission) {
  return active?.scope === scope(admission) && active.participant === admission.context.actor ? active.visible : undefined;
}

export function useManualRun(admission: Admission | undefined) {
  return useSyncExternalStore(subscribe, () => admission ? currentRun(admission) : undefined);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function replaceRun(admission: Admission, expected: ManualRun | undefined, run: ManualRun | undefined) {
  if (currentRun(admission) !== expected) return false;
  if (!run) {
    publish(undefined);
    return true;
  }
  const previous = expected?.id === run.id ? active : undefined;
  // Entries are append-only. Carry the original stored attempts forward from the
  // private snapshot when the current actor's view has their text removed.
  const attempts: ManualRun["attempts"] = { ...run.attempts };
  if (previous) for (const [key, history] of Object.entries(previous.run.attempts)) {
    const existing = history ?? [];
    attempts[key] = [...existing, ...(attempts[key]?.slice(existing.length) ?? [])];
  }
  const stored = { ...run, attempts };
  const actor = admission.context.actor;
  publish({ scope: scope(admission), participant: actor, run: stored, visible: project(stored, actor),
    ...(previous?.cursor && { cursor: previous.cursor }) });
  return true;
}

export function transferRun(from: Admission, to: string) {
  if (active && currentRun(from)) publish({ ...active, participant: to, visible: project(active.run, to) });
}

export function loadCursor(admission: Admission | undefined) {
  if (admission && currentRun(admission)) return active?.cursor;
}

export function rememberCursor(admission: Admission, cursor: Cursor) {
  if (active && currentRun(admission)) active.cursor = cursor;
}
