import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { protectedReadAgeMs } from "./current-connector-read";
import { useCommand } from "./triggers";

type Source = Parameters<AgentContextApiClient["captureArtifact"]>[1]["source"];
export function CaptureArtifact({ client, ws, generation, source, valid }: {
  client: AgentContextApiClient; ws: string; generation: number; source: Source; valid(): boolean;
}) {
  const [saved, setSaved] = useState(false);
  const cmd = useCommand(() => {}, "Artifact access unavailable.");
  async function capture(signal: AbortSignal) {
    setSaved(false);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(protectedReadAgeMs)]);
    if (source.kind === "lambda-investigation") {
      const report = await client.runResult(ws, source.executionId, "investigation", deadline);
      if (report.kind !== "lambda-investigation" || report.executionId !== source.executionId) throw Error();
    }
    if (!valid() || deadline.aborted) throw Error();
    await client.captureArtifact(ws, { source, generation, idempotencyKey: crypto.randomUUID() }, deadline);
    if (!deadline.aborted && valid()) setSaved(true);
  }
  return <div><button className="secondary" disabled={cmd.busy} onClick={() => valid() && void cmd.submit(capture)}>
    Capture artifact</button>{saved && <p role="status">Snapshot saved in Artifacts.</p>}{cmd.error && <p role="alert">{cmd.error}</p>}</div>;
}
