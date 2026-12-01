import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { ReportExportRequestDto, type ArtifactExact } from "@agentcontext/contracts";
import { protectedReadAgeMs } from "./current-connector-read";
import { useCommand } from "./triggers";

export function ReportDownload({ client, ws, generation, version, current }: {
  client: AgentContextApiClient; ws: string; generation: number; version: ArtifactExact["version"]; current(): boolean;
}) {
  const [format, select] = useState<Parameters<AgentContextApiClient["exportArtifactVersion"]>[3]["format"]>("json");
  const proof = useRef(current);
  useLayoutEffect(() => { proof.current = current; }, [current]);
  const cmd = useCommand(() => {}, "Export unavailable. Refresh access and try again.");
  async function download(scope: AbortSignal) {
    const deadline = performance.now() + protectedReadAgeMs;
    const signal = AbortSignal.any([scope, AbortSignal.timeout(protectedReadAgeMs)]);
    const valid = () => !signal.aborted && performance.now() < deadline && proof.current();
    if (!valid()) throw Error();
    const file = await client.exportArtifactVersion(ws, version.artifactId, version.version, { format, generation }, signal);
    if (!valid() || file.artifactId !== version.artifactId || file.version !== version.version ||
        file.digest !== version.digest || file.format !== format) throw Error();
    // Recheck the session and evidence after delivery, even if a previously validated reply was held.
    const fresh = await client.readArtifactVersion(ws, file.artifactId, file.version, signal);
    if (!valid() || fresh.version.digest !== file.digest || fresh.version.version !== file.version ||
        fresh.version.artifactId !== file.artifactId) throw Error();
    const link = document.createElement("a");
    link.download = file.filename;
    link.href = URL.createObjectURL(new Blob([file.text], { type: file.mime }));
    try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 0); }
  }
  return <div className="report-export"><label>Export format<select value={format} disabled={cmd.busy}
    onChange={e => select(ReportExportRequestDto.shape.format.parse(e.target.value))}>
    <option value="json">JSON</option><option value="markdown">Markdown</option><option value="csv">CSV</option>
  </select></label><button disabled={cmd.busy} onClick={() => void cmd.submit(download)}>Export version {version.version}</button>
    {cmd.error && <p role="alert">{cmd.error}</p>}</div>;
}
