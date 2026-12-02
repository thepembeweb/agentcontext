import { MongoClient, type ClientSession, type Db, type ReadConcernLevel } from "mongodb";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { classify, fail, safe, type Failure } from "./errors";

const setting = (min: number, max: number) => z.union([z.number(),z.string().regex(/^\d+$/u)])
  .pipe(z.coerce.number().int().min(min).max(max));
const configuration = z.object({
  uri: z.string().regex(/^mongodb(?:\+srv)?:\/\//u),
  database: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/u).refine(n => !["admin","config","local"].includes(n)),
  environment: z.enum(["development","test","production"]),
  appName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).default("agentcontext"),
  connectMS: setting(50,60000).default(5000), selectMS: setting(50,60000).default(5000),
  operationMS: setting(100,60000).default(10000), transactionMS: setting(100,55000).default(20000),
  minPool: setting(0,100).default(0), maxPool: setting(1,100).default(10), retries: setting(0,8).default(3)
}).strict().refine(c => c.minPool <= c.maxPool);
export type MongoSettings = z.input<typeof configuration>;
export function settings(input: unknown) {
  const parsed = configuration.safeParse(input);
  if (!parsed.success) fail("invalid_input");
  return parsed.data;
}
export type Diagnostic = { operation: string; durationMS: number; retries: number; result: Failure | "ready" | "committed" };
type Observer = (event: Diagnostic) => void;

export class MongoInfrastructure {
  private closing?: Promise<void>;
  private constructor(private readonly client: MongoClient, readonly db: Db,
    private readonly config: ReturnType<typeof settings>, private readonly observe: Observer) {}

  static async open(input: MongoSettings, observe: Observer = () => {}) {
    const config = settings(input);
    return safe(async () => {
      const client = new MongoClient(config.uri, { appName: config.appName, connectTimeoutMS: config.connectMS,
        serverSelectionTimeoutMS: config.selectMS, timeoutMS: config.operationMS, waitQueueTimeoutMS: config.operationMS,
        minPoolSize: config.minPool, maxPoolSize: config.maxPool, retryWrites: false,
        readPreference: "primary", writeConcern: { w: "majority" }, readConcern: { level: "majority" } });
      try {
        await client.connect();
        const db = client.db(config.database);
        const hello = await db.command({ hello: 1 });
        if ((!hello.setName && hello.msg !== "isdbgrid") || !hello.isWritablePrimary ||
            typeof hello.logicalSessionTimeoutMinutes !== "number" || hello.maxWireVersion < 17) fail("unsupported_topology");
        const runtime = new MongoInfrastructure(client, db, config, observe);
        await runtime.transaction("capability", async session => {
          await db.collection("schema_control").findOne({}, { session, projection: { _id: 1 } });
        });
        return runtime;
      } catch (error) { await client.close(); throw error; }
    });
  }

  close() { return this.closing ??= safe(() => this.client.close()); }

  /** Only retry database operations. Never perform network effects or allocate logical IDs in the body. */
  async transaction<T>(operation: string, body: (session: ClientSession) => Promise<T>, readConcern: ReadConcernLevel = "snapshot"): Promise<T> {
    if (this.closing) fail("unavailable");
    const started = performance.now();
    const deadline = started + this.config.transactionMS;
    const session = this.client.startSession({ defaultTimeoutMS: Math.min(this.config.operationMS,this.config.transactionMS) });
    let retries = 0;
    const report = (result: Diagnostic["result"]) => {
      try { this.observe({ operation, result, durationMS: performance.now() - started, retries }); } catch { /* telemetry is best effort */ }
    };
    const retry = () => retries < this.config.retries && performance.now() < deadline;
    try {
      for (;;) {
        session.startTransaction({ readConcern: { level: readConcern }, writeConcern: { w: "majority" }, readPreference: "primary" });
        try {
          const result = await body(session);
          let uncertain = false;
          for (;;) {
            const remaining = Math.floor(deadline - performance.now());
            if (remaining <= 0) fail(uncertain ? "unknown_outcome" : "timeout");
            try { await session.commitTransaction({ timeoutMS: remaining }); break; }
            catch (error) {
              const failure = classify(error);
              if (!["unknown_outcome","timeout","network","unavailable"].includes(failure.code)) {
                if (uncertain) fail("unknown_outcome");
                throw error;
              }
              uncertain = true;
              if (!retry()) fail("unknown_outcome");
              retries++;
            }
          }
          report("committed");
          return result;
        } catch (error) {
          if (session.inTransaction()) await session.abortTransaction().catch(() => {});
          const failure = classify(error);
          if (!["write_conflict","transient"].includes(failure.code) || !retry()) throw failure;
          retries++;
          await delay(Math.min(10 * 2 ** retries, 400, Math.max(0,deadline-performance.now())));
        }
      }
    } catch (error) {
      const failure = classify(error);
      report(failure.code);
      throw failure;
    } finally { await session.endSession(); }
  }
}
