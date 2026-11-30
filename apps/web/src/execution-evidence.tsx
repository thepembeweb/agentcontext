import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { RunSummary } from "@agentcontext/contracts";
import { CitationPointerDto, type CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import { useCurrentRead } from "./current-connector-read";
import { Preview } from "./operation-review";
import { RunResult, citations, citationKey } from "./run-result";

export type WorkspaceClient = { client: AgentContextApiClient; ws: string };
export const pointerKey = (source: CitationPointer) => JSON.stringify(CitationPointerDto.strip().parse(source));
export async function exactCitation(client: AgentContextApiClient, source: CitationPointer, signal: AbortSignal) {
  const citation = await client.getCitation(
    source.workspaceId,
    source.documentId,
    source.revisionId,
    source.chunkId,
    signal
  );
  if (pointerKey(citation) !== pointerKey(source)) throw new Error("Exact source unavailable.");
  return citation;
}

export function EvidenceFields({ values }: { values: object }) {
  return (
    <dl className="details">
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt>{key.replace(/([a-z])([A-Z])/g, "$1 $2")}</dt>
          <dd>
            {value == null ? (
              "Unavailable"
            ) : typeof value !== "object" ? (
              String(value)
            ) : Array.isArray(value) ? (
              value.join(", ") || "None"
            ) : (
              <EvidenceFields values={value} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function SourceDetail({ client, source }: Pick<WorkspaceClient, "client"> & { source: CitationPointer }) {
  const read = useCurrentRead(["exact-source", pointerKey(source)], true, (signal) =>
    exactCitation(client, source, signal)
  );
  return read.data ? (
    <section aria-label="Exact source">
      <h4>Exact source</h4>
      <EvidenceFields values={CitationPointerDto.strip().parse(read.data)} />
      <blockquote>{read.data.excerpt}</blockquote>
    </section>
  ) : (
    <p>Exact source unavailable.</p>
  );
}

export function ResultEvidence({ client, ws, run }: WorkspaceClient & { run: RunSummary }) {
  const [selected, select] = useState("");
  const result = useCurrentRead(["explorer-result", ws, run.id], true, (signal) =>
    client.runResult(ws, run.id, run.kind, signal)
  );
  if (!result.data) return <p>Protected result unavailable.</p>;
  const source = citations(result.data).find((c) => citationKey(c) === selected)?.citation;
  return (
    <>
      <RunResult result={result.data} citation={null} inspect={select} />
      {source && <SourceDetail key={selected} client={client} source={source} />}
    </>
  );
}

export function ApprovalEvidence({ client, ws, id }: WorkspaceClient & { id: string }) {
  const approval = useCurrentRead(["trace-approval", ws, id], true, (signal) =>
    client.getHumanApproval(ws, id, signal)
  );
  return approval.data?.id === id ? (
    <section>
      <h4>Approval preview</h4>
      <p>{approval.data.status}</p>
      <Preview detail={approval.data} />
    </section>
  ) : (
    <p>Approval preview unavailable.</p>
  );
}
export function PolicyEvidence({ client, ws, id, revision }: WorkspaceClient & { id: string; revision: number }) {
  const policy = useCurrentRead(
    ["trace-policy", ws, id, String(revision)],
    true,
    async (signal) =>
      (await client.listToolPolicies(ws, signal)).find((p) => p.id === id && p.revision === revision) ?? null
  );
  return policy.data ? (
    <section>
      <h4>{policy.data.name}</h4>
      <EvidenceFields
        values={{ id, revision, effect: policy.data.effect, tool: policy.data.tool, scope: policy.data.scope }}
      />
    </section>
  ) : (
    <p>Reviewed policy revision unavailable.</p>
  );
}
export function AuditEvidence({ client, ws, id }: WorkspaceClient & { id: string }) {
  const audit = useCurrentRead(["trace-audit", ws, id], true, (signal) => client.getAuditEvent(id, ws, signal));
  const [policy, show] = useState(false);
  const e = audit.data;
  if (!e || e.id !== id || e.workspaceId !== ws) return <p>Audit event unavailable.</p>;
  return (
    <section>
      <h4>{e.action}</h4>
      <EvidenceFields values={{ id: e.id, outcome: e.outcome, timestamp: e.timestamp, ...e.metadata }} />
      {typeof e.metadata.policyId === "string" && typeof e.metadata.policyRevision === "number" && (
        <>
          <button className="quiet" onClick={() => show(!policy)}>
            Inspect policy revision
          </button>
          {policy && (
            <PolicyEvidence
              client={client}
              ws={ws}
              id={e.metadata.policyId}
              revision={e.metadata.policyRevision}
            />
          )}
        </>
      )}
    </section>
  );
}
