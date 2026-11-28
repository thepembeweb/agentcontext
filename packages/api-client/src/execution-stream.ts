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
        if (end > 131072) throw new Error("Invalid event frame");
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const fields = frame.split("\n").filter((line) => line && !line.startsWith(":"));
        if (fields.length) {
          const names = fields.filter((line) => line.startsWith("event: "));
          if (names.length === 1 && names[0] === "event: unavailable") throw new RunAccessLost();
          const data = fields.filter((line) => line.startsWith("data: ")),
            ids = fields.filter((line) => line.startsWith("id: "));
          if (names.length !== 1 || names[0] !== "event: progress" || data.length !== 1 || ids.length > 1)
            throw new Error("Invalid progress frame");
          const page = RunPageDto.parse(JSON.parse(data[0]!.slice(6)));
          if (ids[0]?.slice(4) !== page.events.at(-1)?.eventId) throw new Error("Invalid progress cursor");
          onPage(page);
          if (!page.more && ["succeeded", "failed", "cancelled"].includes(page.run.status)) return;
        }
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
