import { it } from "vitest";
import { InMemoryExecutionRepository } from "@agentcontext/adapters-mock/execution";
import { ExecutionCheckpointInputDto } from "@agentcontext/contracts/execution";
import { ModelResultDto } from "@agentcontext/contracts/model-gateway";
import { executionConformance, executionFixture } from "./execution-conformance";
it("executes the shared admission, ownership, budget and cancellation contract in memory",async () => {
  const e = executionFixture(), scope = { executionId: e.id,simulationGeneration: 1 };
  let ms = Date.parse(e.createdAt), id = 0;
  const clock = { now: () => new Date(ms) }, guard = () => true;
  const store = new InMemoryExecutionRepository({ clock,generation: () => 1,ids: { next: p => p+"-"+ ++id },
    checkpoint: ExecutionCheckpointInputDto,modelResult: ModelResultDto });
  await executionConformance({
    create: input => store.create(e,guard,"key",input),acquire: worker => store.acquireLease(scope,worker,100,guard),
    claim: (f,expectedRevision) => store.transition({ ...scope,fence: f,expectedRevision,status: "running",occurredAt: clock.now().toISOString(),terminalOutcome: null,authorise: guard }),
    reserve: (f,id) => store.reserveModelCall(scope,id,{ maxTotalTokens: 80,maxCostUsdMicros: 80 },guard,f),
    checkpoint: (f,data) => store.persistCheckpoint({ ...e,...scope },data,f,guard),
    history: () => store.listCheckpoints({ ...e,...scope },""),
    input: async () => store.protectedQuestion(e,guard),result: async () => store.protectedResult(e,guard),
    events: async () => store.observe(e,0,guard)?.page?.events ?? [],
    release: f => store.releaseLease(f),renew: f => store.renewLease(f,100),
    cancel: expectedRevision => store.requestCancellation({ ...scope,expectedRevision,requestedAt: clock.now().toISOString(),authorise: guard }),
    read: () => store.findById(e.id)
  },n => { ms += n; });
});
