import { interruptible } from "@agentcontext/credential-management";
import type { ClientSession, Db, Document, Filter, IndexSpecification, MongoClient, OptionalUnlessRequiredId, ReadConcernLevel, UpdateFilter, WithoutId } from "mongodb";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { classify, fail, PersistenceError, type Failure } from "./errors";

const timing = { now: () => performance.now(), sleep: (ms: number) => delay(ms) };
type Timing = typeof timing;
/** Optional narrower authority lifetime supplied by a protected caller. It also governs retries and commit dispatch. */
export interface TransactionBudget {
  signal: AbortSignal;
  remainingMS(): number;
  onCommitDispatch?(operation: string): void;
}
type Limits = { transactionMS: number; operationMS: number; retries: number };
export type Diagnostic = { operation: string; durationMS: number; retries: number; attempts: number;
  bodyCalls: number; commitAttempts: number; result: Failure | "ready" | "committed" };

function bounded<T>(work: Promise<T>, ms: number, failure: Failure): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_,reject) => {
    timer = setTimeout(() => reject(new PersistenceError(failure)),ms);
  });
  return Promise.race([work,limit]).finally(() => clearTimeout(timer));
}

// Keep session ownership, cursor lifetimes and cleanup outside the callback's interface.
function attempt(db: Db, session: ClientSession, remaining: () => number, operationMS: number) {
  const controller = new AbortController();
  let pending: Promise<unknown> | undefined;
  function allowance() {
    const ms = remaining();
    if (controller.signal.aborted || ms <= 0) fail("timeout");
    return ms;
  }
  async function run<T>(command: (options: { session: ClientSession; maxTimeMS: number }) => Promise<T>) {
    const maxTimeMS = Math.min(allowance(),operationMS);
    if (pending) fail("invalid_input"); // The driver requires serial transaction operations.
    const work = command({ session,maxTimeMS });
    pending = work;
    try { return await work; } finally { pending = undefined; }
  }
  const context = {
    databaseName: db.databaseName,
    signal: controller.signal,
    remainingMS: allowance,
    collection<T extends Document = Document>(name: string, database?: string) {
      const c = (database === undefined ? db : db.client.db(database)).collection<T>(name);
      return {
        findOne: (filter: Filter<T>) => run(o => c.findOne(filter,{ ...o,signal: controller.signal })),
        list: (filter: Filter<T>, limit: number) => run(o => c.find(filter,{ ...o,signal: controller.signal }).sort({ id: 1 }).limit(limit).toArray()),
        page: (filter: Filter<T>, sort: Record<string, 1 | -1>, limit: number, indexName?: string) => {
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 257) fail("invalid_input");
          return run(o => c.find(filter,{ ...o,signal: controller.signal,...(indexName && { hint: indexName }) }).sort(sort).limit(limit).toArray());
        },
        count: (filter: Filter<T>, limit: number,indexName?: string) => run(o => c.countDocuments(filter,{ ...o,limit,...(indexName && { hint: indexName }) })),
        sum: (filter: Filter<T>, field: string) => run(async o => {
          const totals = await c.aggregate<{ total: number }>([
            { $match: filter }, { $group: { _id: null, total: { $sum: "$" + field } } }
          ], { ...o,signal: controller.signal }).toArray();
          return totals[0]?.total ?? 0;
        }),
        insertOne: (value: OptionalUnlessRequiredId<T>) => run(o => c.insertOne(value,o)),
        replaceOne: (filter: Filter<T>, value: WithoutId<T>) => run(o => c.replaceOne(filter,value,o)),
        updateOne: (filter: Filter<T>, update: UpdateFilter<T>) => run(o => c.updateOne(filter,update,o)),
        updateMany: (filter: Filter<T>, update: UpdateFilter<T>) => run(o => c.updateMany(filter,update,o)),
        deleteOne: (filter: Filter<T>) => run(o => c.deleteOne(filter,o)),
        updateAndRead: (filter: Filter<T>, update: UpdateFilter<T>) =>
          run(o => c.findOneAndUpdate(filter,update,{ ...o,returnDocument: "after" })),
        createIndex: (keys: IndexSpecification, options: { name: string; unique: boolean }) =>
          run(o => c.createIndex(keys,{ ...options,...o })),
        createIndexes: (specs: { key: Record<string,1>; name: string; unique: boolean }[]) => run(o => c.createIndexes(specs,o))
      };
    }
  };
  return { context, pending: () => pending, retire: () => controller.abort(new PersistenceError("timeout")) };
}
export type TransactionContext = ReturnType<typeof attempt>["context"];

export async function runTransaction<T>(client: MongoClient, db: Db, limits: Limits, operation: string,
  body: (tx: TransactionContext) => Promise<T>, readConcern: ReadConcernLevel,
  observe: (event: Diagnostic) => void, time: Timing = timing, trackCleanup: (work: Promise<void>) => void = () => {}, guard?: TransactionBudget): Promise<T> {
  const started = time.now(), deadline = started + limits.transactionMS;
  const remaining = () => Math.floor(Math.min(deadline - time.now(), guard?.remainingMS() ?? Infinity));
  function budget() {
    const ms = remaining();
    if (ms <= 0) fail("timeout");
    return ms;
  }
  const counts = { retries: 0, attempts: 0, bodyCalls: 0, commitAttempts: 0 };
  function report(result: Diagnostic["result"]) {
    try { observe({ ...counts,operation,result,durationMS: time.now()-started }); } catch { /* diagnostics are best effort */ }
  }
  try {
    for (;;) {
      const ms = budget();
      const session = client.startSession();
      const active = attempt(db,session,remaining,limits.operationMS);
      guard?.signal.addEventListener("abort", active.retire, { once: true });
      let commit: Promise<void> | undefined;
      let uncertain = false;
      let confirmed = false;
      try {
        session.startTransaction({ readConcern: { level: readConcern }, writeConcern: { w: "majority" },
          readPreference: "primary",maxCommitTimeMS: Math.min(ms,limits.operationMS) });
        counts.attempts++;
        const bodyMS = budget();
        const work = Promise.resolve().then(() => {
          budget();
          counts.bodyCalls++;
          return body(active.context);
        });
        const result = await bounded(guard ? interruptible(work,guard.signal) : work,bodyMS,"timeout");
        if (active.pending()) fail("invalid_input");
        active.retire();
        for (;;) {
          const left = remaining();
          if (left <= 0) fail(uncertain ? "unknown_outcome" : "timeout");
          counts.commitAttempts++;
          guard?.onCommitDispatch?.(operation);
          commit = guard ? session.commitTransaction({ timeoutMS: left }) : session.commitTransaction();
          try {
            await bounded(commit,left,"unknown_outcome");
            confirmed = true;
            break;
          } catch (error) {
            const failure = classify(error);
            if (!["unknown_outcome","timeout","network","unavailable"].includes(failure.code)) {
              if (uncertain) fail("unknown_outcome");
              throw failure;
            }
            uncertain = true;
            if (remaining() <= 0 || counts.retries >= limits.retries) fail("unknown_outcome");
            // A foreground timer never starts a second commit while the first is in flight.
            await bounded(commit.catch(() => {}),remaining(),"unknown_outcome");
            counts.retries++;
          }
        }
        return result;
      } catch (error) {
        const failure = classify(error);
        if (!commit && remaining() <= 0) fail("timeout");
        if (uncertain || !["write_conflict","transient"].includes(failure.code)) throw failure;
        budget();
        if (counts.retries >= limits.retries) throw failure;
      } finally {
        guard?.signal.removeEventListener("abort", active.retire);
        const command = commit ?? active.pending();
        active.retire();
        // A pending driver call exclusively owns this session until it settles. A detached
        // callback only retains the retired context. Never abort/end concurrently with a command.
        const cleanup = (async () => {
          try {
            await command?.catch(() => {});
            if (session.inTransaction()) await session.abortTransaction();
          } finally { await session.endSession(); }
        })();
        trackCleanup(cleanup);
        const cleanupMS = Math.min(1000,limits.operationMS);
        try { await bounded(cleanup,cleanupMS,"cleanup_failed"); }
        catch {
          if (confirmed || uncertain) fail("unknown_outcome");
          // Quarantine continues, even after the caller's cleanup allowance elapses.
          if (remaining() > 0) fail("cleanup_failed");
          fail("timeout");
        }
        if (confirmed) report("committed");
      }
      counts.retries++;
      await time.sleep(Math.min(10 * 2 ** counts.retries,400,budget()));
    }
  } catch (error) {
    const failure = classify(error);
    report(failure.code);
    throw failure;
  }
}
