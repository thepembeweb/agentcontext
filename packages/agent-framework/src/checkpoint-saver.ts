import { safeTraceObserver } from "@agentcontext/ports/execution";
import {
  BaseCheckpointSaver, compareWritesSortKeys, writesSortKey, WRITES_IDX_MAP,
  type Checkpoint, type CheckpointTuple, type CheckpointMetadata, type CheckpointListOptions,
  type ChannelVersions, type PendingWrite
} from "@langchain/langgraph-checkpoint";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { CheckpointJsonDto } from "@agentcontext/contracts/execution";
import { GraphExecutionError, type ExecutionCheckpoint } from "@agentcontext/domain/execution";
import type { ExecutionHandler } from "@agentcontext/ports/execution";

export type GraphRun = Parameters<ExecutionHandler["execute"]>[0];
type Config = CheckpointTuple["config"];
export type GraphBarrier = (point: string) => Promise<void>;

/** Root graph only. Raw framework configuration is never forwarded into operational state. */
export class ExecutionCheckpointSaver extends BaseCheckpointSaver {
  constructor(private readonly run: GraphRun, private readonly barrier?: GraphBarrier, private readonly coordinated = false) { super(); }

  // 1.0.1 chains full puts but can start the next task or putWrites before that chain settles.
  // These promises coordinate callback order only. The repository remains the source of every tuple.
  private readonly waiting = new Map<string, Set<() => void>>();
  private readonly writes = new Map<string, Set<Promise<void>>>();
  private persistenceError: { cause: unknown } | null = null;

  private wake(id: string) {
    for (const notify of this.waiting.get(id) ?? []) notify();
    this.waiting.delete(id);
  }

  private failed(error: unknown): never {
    this.persistenceError ??= { cause: error };
    for (const id of this.waiting.keys()) this.wake(id);
    throw error;
  }

  async committed(id: unknown): Promise<void> {
    if (typeof id !== "string") throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    const access = this.run.persistence ?? await this.run.graphAccess();
    const signal = this.run.signal;
    // Subscribe before the awaited read. A concurrent Mongo commit may wake us during that read.
    let notify!: () => void;
    const committed = new Promise<void>(resolve => { notify = resolve; });
    const waiters = this.waiting.get(id) ?? new Set();
    waiters.add(notify);
    this.waiting.set(id,waiters);
    signal.addEventListener("abort",notify,{ once: true });
    try {
      if (await access.checkpoint(id)) return;
      if (this.coordinated && !signal.aborted && !this.persistenceError) await committed;
      if (this.persistenceError) throw this.persistenceError.cause;
      if (!await access.checkpoint(id)) throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED");
    } finally {
      signal.removeEventListener("abort",notify);
      waiters.delete(notify);
      if (!waiters.size && this.waiting.get(id) === waiters) this.waiting.delete(id);
    }
  }

  private scope(config: Config): string | undefined {
    const c = config.configurable;
    if (c?.thread_id !== this.run.execution.id || (c.checkpoint_ns ?? "") !== "" ||
        (c.checkpoint_id !== undefined && (typeof c.checkpoint_id !== "string" || !c.checkpoint_id))) {
      throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    }
    return c.checkpoint_id;
  }

  private config(id: string): Config {
    return { configurable: { thread_id: this.run.execution.id, checkpoint_ns: "", checkpoint_id: id } };
  }

  private stateOf(checkpoint: Checkpoint) {
    const channels = checkpoint.channel_values;
    const start = channels.__start__;
    const input = channels.data ?? (start && typeof start === "object" && "data" in start ? start.data : undefined);
    const state = RuntimeGraphStateDto.safeParse(input);
    const pinned = this.run.execution.compositionSnapshot.graph;
    if (!state.success || state.data.executionId !== this.run.execution.id ||
        state.data.graph.id !== pinned.id || state.data.graph.version !== pinned.version) {
      throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    }
    return state.data;
  }

  private async tuple(record: ExecutionCheckpoint): Promise<CheckpointTuple> {
    const { execution } = this.run;
    const parsed = NativeGraphEnvelopeDto.safeParse(record.state);
    if (!parsed.success || record.formatVersion !== 1 || parsed.data.checkpoint.id !== record.id ||
        record.namespace !== "" || record.executionId !== execution.id || record.threadId !== execution.id ||
        record.workspaceId !== execution.workspaceId || record.organisationId !== execution.organisationId ||
        record.simulationGeneration !== execution.simulationGeneration ||
        record.graph.id !== execution.compositionSnapshot.graph.id || record.graph.version !== execution.compositionSnapshot.graph.version) {
      throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    }
    const { checkpoint, metadata } = parsed.data;
    this.stateOf(checkpoint);
    const rows = [...await (this.run.persistence ?? await this.run.graphAccess()).pending(record.id)].sort((a, b) =>
      compareWritesSortKeys(writesSortKey(a.taskPath, a.taskId, a.index), writesSortKey(b.taskPath, b.taskId, b.index)));
    return {
      config: this.config(record.id), checkpoint, metadata,
      ...(record.parentId ? { parentConfig: this.config(record.parentId) } : {}),
      pendingWrites: rows.map((row) => [row.taskId, row.channel, row.value])
    };
  }

  async getTuple(config: Config) {
    const id = this.scope(config);
    const access = await this.run.graphAccess();
    const checkpoint = await (this.run.persistence ?? access).checkpoint(id);
    if (!checkpoint) return undefined;
    const tuple = await this.tuple(checkpoint);
    safeTraceObserver(access.checkpointRestored, access.traceLost)(checkpoint.id);
    return tuple;
  }

  async *list(config: Config, options: CheckpointListOptions = {}) {
    const id = this.scope(config);
    const before = options.before && this.scope(options.before);
    const records = await (this.run.persistence ?? await this.run.graphAccess()).checkpoints();
    const ceiling = before ? records.find((r) => r.id === before)?.sequence ?? 0 : Infinity;
    let remaining = options.limit ?? Infinity;
    for (const record of [...records].reverse()) {
      if (remaining <= 0) break;
      if ((id && record.id !== id) || record.sequence >= ceiling) continue;
      const tuple = await this.tuple(record);
      const metadata: Record<string, unknown> = tuple.metadata ?? {};
      if (Object.entries(options.filter ?? {}).some(([key, value]) =>
        JSON.stringify(metadata[key]) !== JSON.stringify(value))) continue;
      remaining--;
      yield tuple;
    }
  }

  async put(config: Config, checkpoint: Checkpoint, metadata: CheckpointMetadata, newVersions: ChannelVersions): Promise<Config> {
    try {
      return await this.persist(config, checkpoint, metadata, newVersions);
    } catch (error) {
      if (this.coordinated) return this.failed(error);
      throw error;
    }
  }

  private async persist(config: Config, checkpoint: Checkpoint, metadata: CheckpointMetadata, newVersions: ChannelVersions): Promise<Config> {
    const parentId = this.scope(config) ?? null;
    if (parentId) await Promise.all(this.writes.get(parentId) ?? []);
    if (this.persistenceError) throw this.persistenceError.cause;
    const state = { format: 1, checkpoint, metadata, newVersions };
    const bounded = CheckpointJsonDto.safeParse(state);
    if (!bounded.success || !NativeGraphEnvelopeDto.safeParse(state).success) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    const edge = this.stateOf(checkpoint).edge;
    await this.barrier?.("before-checkpoint");
    const status = await this.run.persistCheckpoint({
      id: checkpoint.id, parentId, namespace: "", graph: this.run.execution.compositionSnapshot.graph, formatVersion: 1,
      state: bounded.data, invocationResults: edge && edge.parentId === parentId ? edge.links : [], pendingWrites: []
    });
    if (status !== "persisted" && status !== "unchanged") {
      throw new GraphExecutionError(status === "stale_lease" ? "EXECUTION_LEASE_LOST" :
        status === "stale_authorisation" || status === "authorisation_denied" ? "AUTHORIZATION_REVOKED" :
        status === "invocation_unresolved" ? "UNRESOLVED_TOOL_INVOCATION" : "CHECKPOINT_PERSISTENCE_FAILED");
    }
    this.wake(checkpoint.id);
    await this.barrier?.("after-checkpoint");
    return this.config(checkpoint.id);
  }

  putWrites(config: Config, writes: PendingWrite[], taskId: string, taskPath = ""): Promise<void> {
    const id = this.scope(config);
    if (!id) return Promise.reject(new GraphExecutionError("INCOMPATIBLE_CHECKPOINT"));
    const operation = this.storeWrites(id, writes, taskId, taskPath);
    const active = this.writes.get(id) ?? new Set();
    active.add(operation);
    this.writes.set(id, active);
    const remove = () => { active.delete(operation); if (!active.size) this.writes.delete(id); };
    // LangGraph collects these promises at run exit. Notify blocked nodes immediately on a failed native callback.
    void operation.then(remove, (error: unknown) => {
      remove();
      if (this.coordinated) {
        this.persistenceError ??= { cause: error };
        for (const key of this.waiting.keys()) this.wake(key);
      }
    });
    return operation;
  }

  private async storeWrites(id: string, writes: PendingWrite[], taskId: string, taskPath: string) {
    await this.committed(id);
    const rows = writes.map(([channel, raw], ordinal) => {
      // Native errors can contain stacks. Only the normalised failure is recoverable evidence.
      const value = channel === "__error__" ? { message: "Graph task failed." } : raw;
      const parsed = CheckpointJsonDto.safeParse(value);
      if (!parsed.success) throw new GraphExecutionError("INVALID_GRAPH_STATE");
      return { taskId, taskPath, channel, index: WRITES_IDX_MAP[channel] ?? ordinal, value: parsed.data };
    });
    await this.barrier?.("before-pending-writes");
    await (this.run.persistence ?? await this.run.graphAccess()).putPending(id, rows);
    await this.barrier?.("after-pending-writes");
  }

  async deleteThread(): Promise<void> { throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED"); }
}
