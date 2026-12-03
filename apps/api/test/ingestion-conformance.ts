import { expect,vi } from "vitest";
import { IngestionService,PlatformConflictError } from "@agentcontext/application";
import { apiContract } from "@agentcontext/contracts";
import type { client } from "./knowledge-conformance";

export async function createIngestionFixture(call: ReturnType<typeof client>) {
  const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
    type: "knowledge",name: "Processing",description: "" },201)).data;
  const p = { id: ws.id };
  const note = apiContract.createQuickNote.responses[201].parse(await call("createQuickNote",p,{
    title: "Delivery",content: "Delivery preserves order.",tags: [] },201)).data;
  const source = apiContract.createSource.responses[201].parse(await call("createSource",p,{
    name: "Notes",type: "quick-notes",connectorId: null,configuration: { noteIds: [note.id] } },201)).data;
  const sp = { ...p,sourceId: source.id };
  const { job } = apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data;
  return { p,sp,owner: note.createdBy,jp: { ...p,jobId: job!.id },job: job! };
}

export async function canonicalFailure(call: ReturnType<typeof client>,jp: { id: string; jobId: string }) {
  vi.spyOn(IngestionService.prototype,"advance").mockImplementationOnce(async function(this: IngestionService,actor,_ws,job) {
    await this.failRunning(job,actor);
    await this.failRunning(job,actor);
    throw new PlatformConflictError("Processing stopped");
  });
  await call("runIngestionJob",jp,{},409);
  const failed = apiContract.getIngestionJob.responses[200].parse(await call("getIngestionJob",jp)).data;
  expect(failed).toMatchObject({ status: "failed",attempt: 1,currentStage: "failed",error: { code: "EXECUTION_INTERRUPTED" } });
  return failed;
}
