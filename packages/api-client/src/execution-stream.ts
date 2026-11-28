import { RunPageDto, type RunPage } from "@agentcontext/contracts";

/** Decode complete SSE frames across arbitrary network chunks. End-of-stream never implies success. */
export async function consumeRunStream(body: ReadableStream<Uint8Array>, onPage: (page: RunPage) => void) {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end = pending.indexOf("\n\n");
      while (end >= 0) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (frame.startsWith("event: unavailable")) throw new RunAccessLost();
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) onPage(RunPageDto.parse(JSON.parse(data.slice(6))));
        end = pending.indexOf("\n\n");
      }
      if (pending.length > 131072) throw new Error("Invalid event frame");
    }
    if (pending) throw new Error("Incomplete event frame");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export class RunAccessLost extends Error {
  constructor() {
    super("Execution access is unavailable.");
  }
}
