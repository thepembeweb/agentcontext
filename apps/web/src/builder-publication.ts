import { useState } from "react";
import type { Selection } from "./builder-fields";

// A fresh object identifies one submission, even for identical template inputs.
export type PublicationAttempt = Readonly<Selection>;
export function useBuilderPublication(organisationId: string | undefined, workspaceId: string | undefined) {
  const [entries, setEntries] = useState<Record<string, { attempt: PublicationAttempt; uncertain: boolean }>>({});
  const key = JSON.stringify([organisationId, workspaceId]);
  function settle(attempt: PublicationAttempt, uncertain: boolean) {
    setEntries(entries => {
      if (entries[key]?.attempt !== attempt) return entries;
      const next = { ...entries };
      if (uncertain) next[key] = { attempt, uncertain };
      else delete next[key];
      return next;
    });
  }
  return {
    unresolved: entries[key]?.uncertain ? entries[key]?.attempt : undefined,
    begin(attempt: PublicationAttempt) { setEntries(entries => ({ ...entries, [key]: { attempt, uncertain: false } })); },
    settle
  };
}
