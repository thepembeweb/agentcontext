import type { FastifyReply } from "fastify";
import { AuthenticationError, AuthorisationDeniedError } from "@agentcontext/application";
import { ExecutionNotFoundError } from "@agentcontext/application/execution";
import { setTimeout as pause } from "node:timers/promises";
import { RunPageDto } from "@agentcontext/contracts";
import { executeOperation, prepareRunPage, type TransportRequest, type TransportDependencies } from "@agentcontext/transport";

/** A bounded cursor drain. Nothing is enqueued for a slow or disconnected subscriber. */
export async function streamExecution(
  reply: FastifyReply,
  request: TransportRequest,
  deps: TransportDependencies,
  shutdown: AbortSignal
) {
  const initial = await executeOperation("readRunEvents", request, deps);
  if (initial.status !== 200) return reply.header("cache-control", "no-store").status(initial.status).send(initial.body);
  reply.hijack();
  const socket = reply.raw;
  const controller = new AbortController();
  const close = () => controller.abort();
  socket.once("close", close);
  shutdown.addEventListener("abort", close, { once: true });
  socket.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    "x-accel-buffering": "no",
    vary: "Accept, Cookie"
  });
  let query = request.query;
  try {
    while (!controller.signal.aborted && !shutdown.aborted) {
      const read = await prepareRunPage({ ...request, query }, deps);
      if (controller.signal.aborted || shutdown.aborted) break;
      const page = RunPageDto.parse(read());
      const cursor = page.events.at(-1)?.eventId;
      const frame = (cursor ? "id: " + cursor + "\n" : "") + "event: progress\ndata: " + JSON.stringify(page) + "\n\n";
      // Disconnect on a full socket buffer. The client resumes from its last applied cursor.
      const writable = socket.write(frame);
      if (!writable || (!page.more && ["succeeded", "failed", "cancelled"].includes(page.run.status))) break;
      if (cursor) query = { after: cursor };
      if (!page.more) await pause(500, undefined, { signal: controller.signal });
    }
  } catch (error) {
    const denied = error instanceof AuthenticationError || error instanceof AuthorisationDeniedError ||
      error instanceof ExecutionNotFoundError;
    if (denied && !controller.signal.aborted && !socket.destroyed) socket.write("event: unavailable\ndata: {}\n\n");
  } finally {
    socket.off("close", close);
    shutdown.removeEventListener("abort", close);
    socket.end();
  }
}
