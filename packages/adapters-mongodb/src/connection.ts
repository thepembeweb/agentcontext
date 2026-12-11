import { MongoClient, type Db, type ReadConcernLevel } from "mongodb";
import { runTransaction, type Diagnostic, type TransactionBudget, type TransactionContext } from "./transaction";
import { z } from "zod";
import { fail, safe } from "./errors";

export type { Diagnostic } from "./transaction";
export const atlassianBrowserFixtureMongoPort = 27173;
export const atlassianBrowserFixtureMongoApp = "ac-atlassian-browser-fixture";

const setting = (min: number, max: number) => z.union([z.number(),z.string().regex(/^\d+$/u)])
  .pipe(z.coerce.number<string | number>().int().min(min).max(max));
const configuration = z.object({
  uri: z.string().regex(/^mongodb(?:\+srv)?:\/\//u),
  database: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/u).refine(n => !["admin","config","local"].includes(n)),
  environment: z.enum(["development","test","production"]),
  appName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).default("agentcontext"),
  connectMS: setting(50,60000).default(5000), selectMS: setting(50,60000).default(5000),
  operationMS: setting(100,60000).default(10000), transactionMS: setting(100,55000).default(20000),
  minPool: setting(0,100).default(0), maxPool: setting(1,100).default(10), retries: setting(0,8).default(3),
  requireTls: z.boolean().default(false)
}).strict().refine(c => c.minPool <= c.maxPool);
export type MongoSettings = z.input<typeof configuration>;
export function settings(input: unknown) {
  const parsed = configuration.safeParse(input);
  if (!parsed.success) fail("invalid_input");
  return parsed.data;
}
export function pilotMongoSettings(env: NodeJS.ProcessEnv) {
  return settings({
    uri: env.MONGODB_URI, database: env.MONGODB_DATABASE, environment: "production", requireTls: true,
    connectMS: env.MONGODB_CONNECT_MS, selectMS: env.MONGODB_SELECT_MS, operationMS: env.MONGODB_OPERATION_MS
  });
}
type Observer = (event: Diagnostic) => void;

export class MongoInfrastructure {
  private readonly outstanding = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private constructor(private readonly client: MongoClient, readonly db: Db,
    private readonly config: ReturnType<typeof settings>, private readonly observe: Observer) {}
  get environment() { return this.config.environment; }

  static async open(input: MongoSettings, observe: Observer = () => {}) {
    const config = settings(input);
    return safe(async () => {
      const client = new MongoClient(config.uri, { appName: config.appName, connectTimeoutMS: config.connectMS,
        serverSelectionTimeoutMS: config.selectMS, socketTimeoutMS: config.operationMS, waitQueueTimeoutMS: config.operationMS,
        minPoolSize: config.minPool, maxPoolSize: config.maxPool, retryWrites: false,
        readPreference: "primary", writeConcern: { w: "majority" }, readConcern: { level: "majority" } });
      let runtime: MongoInfrastructure | undefined;
      try {
        if (client.options.timeoutMS !== undefined) fail("invalid_input");
        const { tls, rejectUnauthorized, checkServerIdentity, tlsInsecure } = client.options;
        // The driver normalizes the URI's certificate and hostname bypass options into TLS options.
        if (config.requireTls && (!tls || rejectUnauthorized === false || checkServerIdentity || tlsInsecure ||
            process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")) fail("invalid_input");
        await client.connect();
        const db = client.db(config.database);
        const hello = await db.command({ hello: 1 });
        if ((!hello.setName && hello.msg !== "isdbgrid") || !hello.isWritablePrimary ||
            typeof hello.logicalSessionTimeoutMinutes !== "number" || hello.maxWireVersion < 17) fail("unsupported_topology");
        runtime = new MongoInfrastructure(client, db, config, observe);
        await runtime.transaction("capability", async tx => {
          await tx.collection("schema_control").findOne({});
        });
        return runtime;
      } catch (error) { await (runtime ? runtime.close() : client.close()); throw error; }
    });
  }

  isCredentialFixture() {
    if (this.config.environment !== "test") return false;
    if (this.config.uri === "mongodb://127.0.0.1:27171/?replicaSet=acrs&directConnection=true") {
      return /^ac_m611a_test_[a-z0-9_]+$/u.test(this.db.databaseName);
    }
    return this.config.appName === atlassianBrowserFixtureMongoApp &&
      this.config.uri === `mongodb://127.0.0.1:${atlassianBrowserFixtureMongoPort}/?replicaSet=acrs&directConnection=true` &&
      /^ac_m611a_test_[a-f0-9]{32}$/u.test(this.db.databaseName);
  }

  /** Operational fixtures share the same disposable replica, including its grant registry database. */
  sharesCredentialFixture(other: MongoInfrastructure) {
    return this.config.uri === other.config.uri && this.isCredentialFixture() && other.isCredentialFixture();
  }

  private track<T>(work: Promise<T>) {
    this.outstanding.add(work);
    const settled = () => { this.outstanding.delete(work); };
    void work.then(settled,settled);
    return work;
  }

  close() {
    return this.closing ??= safe(async () => {
      while (this.outstanding.size) await Promise.allSettled([...this.outstanding]);
      await this.client.close();
    });
  }

  async readRecoveryReceipt<T>(body: (tx: TransactionContext) => Promise<T>) {
    const independent = await MongoInfrastructure.open(this.config,this.observe);
    try { return await independent.transaction("recovery-receipt",body); }
    finally { await independent.close(); }
  }

  /** Only retry database operations. Never perform network effects or allocate logical IDs in the body. */
  async transaction<T>(operation: string, body: (tx: TransactionContext) => Promise<T>, readConcern: ReadConcernLevel = "snapshot", guard?: TransactionBudget): Promise<T> {
    if (this.closing) fail("unavailable");
    return this.track(runTransaction(this.client,this.db,this.config,operation,body,readConcern,this.observe,undefined,work => this.track(work),guard));
  }
}
