import type { FastifyInstance } from "fastify";
import { ApiError, TaskWebhookAddressDto } from "@agentcontext/contracts";
import { PersistenceError } from "@agentcontext/adapters-mongodb";
import type { Clock } from "@agentcontext/ports";
import type { durableTaskAdmission } from "./task-background-admission";

const requestLimit = 1024;
const addressCodec = TaskWebhookAddressDto.omit({ organisationId: true });
const minute = 60_000;

export function registerTaskWebhook(app: FastifyInstance, organisationId: string, clock: Clock,
  ingress: Pick<ReturnType<typeof durableTaskAdmission>,"webhook"|"auditWebhookDenial">) {
  app.register(async routes => {
    // Signature verification covers the exact UTF-8 body rather than its reserialised JSON form.
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser("application/json",{ parseAs: "buffer",bodyLimit: requestLimit },(_req,body,done) => done(null,body));
    let window = -1;
    const sources = new Map<string,number>();
    routes.post("/api/v1/background/workspaces/:workspaceId/triggers/:triggerId/endpoints/:endpointId/events",
      { bodyLimit: requestLimit },async (req,reply) => {
        reply.header("cache-control","no-store");
        const reject = (status: 404 | 429 | 503) => reply.code(status).send(ApiError.parse({ requestId: req.id,
          code: status === 404 ? "NOT_FOUND" : status === 429 ? "RATE_LIMITED" : "INTERNAL",
          message: status === 404 ? "Endpoint unavailable" : status === 429 ? "Request limit reached" : "Service unavailable" }));
        const current = Math.floor(clock.now().getTime() / minute);
        if (current > window) { window = current; sources.clear(); }
        const count = sources.get(req.ip) ?? 0;
        if (count >= 32 || count === 0 && sources.size >= 1024) return reject(429);
        sources.set(req.ip,count + 1);
        const params = addressCodec.safeParse(req.params);
        const signature = req.headers["x-agentcontext-signature"];
        if (!params.success || typeof signature !== "string" || !Buffer.isBuffer(req.body)) return reject(404);
        let body: string;
        try { body = new TextDecoder("utf-8",{ fatal: true,ignoreBOM: true }).decode(req.body); } catch { return reject(404); }
        const lifetime = new AbortController();
        const close = () => lifetime.abort();
        reply.raw.once("close",close);
        try {
          const result = await ingress.webhook({ ...params.data,organisationId },signature,body,lifetime.signal);
          if (result.status === "obsolete") return reject(404);
          return reply.code(202).send({ data: result });
        } catch (error) {
          if (error instanceof PersistenceError) {
            if (error.code === "conflict") return reject(429);
            if (error.code === "not_found") {
              await ingress.auditWebhookDenial({ ...params.data,organisationId }).catch(() => {});
              return reject(404);
            }
          }
          return reject(503);
        } finally { reply.raw.off("close",close); }
      });
  });
}
