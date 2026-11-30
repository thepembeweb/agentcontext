import { useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import type { RunSummary } from "@agentcontext/contracts";
import { CitationPointerDto, type CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import { useCurrentRead } from "./current-connector-read";
import { exactCitation, pointerKey, type WorkspaceClient } from "./execution-evidence";
import { citations } from "./run-result";
import { finished } from "./run-events";

export type Dataset = Awaited<ReturnType<AgentContextApiClient["createAgentDataset"]>>;
type Profile = NonNullable<
  Awaited<ReturnType<AgentContextApiClient["getProfileConfiguration"]>>["versions"][number]["configuration"]
>;
type Scope = Profile["knowledgeScopes"][number];
export async function terminalRuns(client: AgentContextApiClient, ws: string, signal: AbortSignal) {
  const runs: RunSummary[] = [],
    cursors = new Set<string>();
  let after: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await client.listAgentRuns(ws, after, signal);
    const terminal = page.runs.filter((r) => finished(r.status));
    const current = await Promise.all(
      terminal.map(async (run) => {
        const trace = await eligible(() => client.executionTrace(ws, run.id, undefined, signal));
        return trace?.executionId === run.id && trace.generation === run.simulationGeneration ? run : null;
      })
    );
    runs.push(...current.filter((run): run is RunSummary => run !== null));
    after = page.next ?? undefined;
    if (after && cursors.has(after)) throw new Error("Execution history changed.");
    if (after) cursors.add(after);
  } while (after);
  return [...new Map(runs.map((r) => [r.id, r])).values()];
}
export async function eligible<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AgentContextApiError && ["NOT_FOUND", "FORBIDDEN"].includes(error.details.code))
      return null;
    throw error;
  }
}
export function permits(scopes: Scope[], p: CitationPointer) {
  return scopes.some(
    (s) =>
      s.workspaceId === p.workspaceId &&
      (s.type === "workspace" ||
        (s.type === "document" ? s.documentId === p.documentId : s.collectionId === p.collectionId))
  );
}
export async function anchorEvidence(
  client: AgentContextApiClient,
  ws: string,
  run: RunSummary,
  signal: AbortSignal
) {
  const [trace, profile, result] = await Promise.all([
    client.executionTrace(ws, run.id, undefined, signal),
    client.getProfileConfiguration(ws, run.agentProfileId, signal),
    run.status === "succeeded" ? client.runResult(ws, run.id, run.kind, signal) : null
  ]);
  if (trace.executionId !== run.id || trace.generation !== run.simulationGeneration || trace.workspaceId !== ws)
    throw new Error("Execution changed.");
  const scopes =
    profile.versions.find((v) => v.id === trace.profileVersionId)?.configuration?.knowledgeScopes ?? [];
  return {
    scopes,
    citations: result ? citations(result).map((c) => CitationPointerDto.strip().parse(c.citation)) : []
  };
}
export function SourceSearch({
  client,
  scopes,
  add
}: Pick<WorkspaceClient, "client"> & { scopes: Scope[]; add: (p: CitationPointer) => void }) {
  const [text, setText] = useState(""),
    [query, search] = useState("");
  const hits = useCurrentRead(
    ["golden-sources", JSON.stringify(scopes), query],
    !!query && !!scopes.length,
    async (signal) => {
      const lists = await Promise.all(
        [...new Set(scopes.map((s) => s.workspaceId))].map(async (ws) => {
          const selected = scopes.filter((s) => s.workspaceId === ws);
          const result = await client.searchKnowledge(
            ws,
            {
              query,
              strategy: "lexical",
              topK: 20,
              ...(selected.every((s) => s.type === "collection") && {
                collectionIds: selected.map((s) => s.collectionId)
              })
            },
            signal
          );
          return result.data
            .filter((h) => permits(selected, h.citation))
            .map((h) => ({ title: h.title, pointer: CitationPointerDto.strip().parse(h.citation) }));
        })
      );
      return lists.flat();
    }
  );
  return (
    <fieldset>
      <legend>Find an expected published source</legend>
      <label>
        Search pinned knowledge scopes
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            search("");
          }}
        />
      </label>
      <button
        type="button"
        className="secondary"
        disabled={!text.trim() || !scopes.length}
        onClick={() => search(text.trim())}
      >
        Search published sources
      </button>
      {query &&
        (hits.data ? (
          <ul className="clean-list">
            {hits.data.map((h) => (
              <li key={pointerKey(h.pointer)}>
                <strong>{h.title}</strong>
                <small>{Object.values(h.pointer).join(" · ")}</small>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    if (hits.isCurrent()) add(h.pointer);
                  }}
                >
                  Select source
                </button>
              </li>
            ))}
            {!hits.data.length && <li>No eligible matches.</li>}
          </ul>
        ) : (
          <p>Current sources unavailable.</p>
        ))}
    </fieldset>
  );
}
export async function sourceEvidence(
  client: AgentContextApiClient,
  sources: CitationPointer[],
  signal: AbortSignal
) {
  const entries = await Promise.all(
    sources.map(async (p) => [pointerKey(p), await eligible(() => exactCitation(client, p, signal))] as const)
  );
  return new Map(entries);
}
