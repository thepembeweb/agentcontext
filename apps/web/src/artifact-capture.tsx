import { useMemo, useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { protectedReadAgeMs } from "./current-connector-read";
import { useCommand } from "./triggers";

type Source = Parameters<AgentContextApiClient["captureArtifact"]>[1]["source"];
type Attempt = { key: string; conflict: boolean };

// Keep retry identity at the selection owner, across temporary loss of the protected controls.
export function useCaptureAttempts(client: AgentContextApiClient, ws: string, selection: string) {
  return useMemo(() => new Map<string, Attempt>(), [client, ws, selection]);
}

type Props = {
  client: AgentContextApiClient; ws: string; generation: number; source: Source; valid(): boolean;
  attempts: ReturnType<typeof useCaptureAttempts>;
};
export function CaptureArtifact(props: Props) {
  const scope = JSON.stringify([props.ws, props.generation, props.source]);
  return <CaptureControl key={scope} {...props} scope={scope}/>;
}
function CaptureControl({ client, ws, generation, source, valid, attempts, scope }: Props & { scope: string }) {
  const [saved, setSaved] = useState(false);
  const cmd = useCommand(() => {}, "Artifact access unavailable.");
  const pending = attempts.get(scope);
  async function capture(signal: AbortSignal, startNew: boolean) {
    if (startNew) attempts.delete(scope);
    setSaved(false);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(protectedReadAgeMs)]);
    if (source.kind === "lambda-investigation") {
      const report = await client.runResult(ws, source.executionId, "investigation", deadline);
      if (report.kind !== "lambda-investigation" || report.executionId !== source.executionId) throw Error();
    }
    if (!valid() || deadline.aborted) throw Error();
    const attempt = attempts.get(scope) ?? { key: crypto.randomUUID(), conflict: false };
    attempts.set(scope, attempt);
    try {
      await client.captureArtifact(ws, { source, generation, idempotencyKey: attempt.key }, deadline);
    } catch (err) {
      if (err instanceof AgentContextApiError && err.details.code === "CONFLICT") attempt.conflict = true;
      throw err;
    }
    if (deadline.aborted || !valid()) throw Error();
    attempts.delete(scope);
    setSaved(true);
  }
  const submit = (startNew: boolean) => valid() && void cmd.submit(signal => capture(signal, startNew));
  return <div>
    {!pending?.conflict && <button className="secondary" disabled={cmd.busy} onClick={() => submit(false)}>
      {pending ? "Retry capture" : "Capture artifact"}</button>}
    {pending && <button className="secondary" disabled={cmd.busy} onClick={() => submit(true)}>Start new capture</button>}
    {saved && <p role="status">Snapshot saved in Artifacts.</p>}
    {pending?.conflict ? <p role="alert">Capture conflict. The source may have changed. Start a new capture to save the current snapshot.</p>
      : cmd.error && <p role="alert">{pending ? "Capture unconfirmed. Retry to check this attempt." : cmd.error}</p>}
  </div>;
}
