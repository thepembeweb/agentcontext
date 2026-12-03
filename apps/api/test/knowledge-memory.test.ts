import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { canonicalFailure,createIngestionFixture } from "./ingestion-conformance";
import { InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import { checkReviewCommand,publicationJourney } from "./publication-transition-conformance";
import { createBootstrap } from "../src/bootstrap";
import { buildServer } from "../src/server";
import { ScryptPasswordHasher } from "../src/security";
import { email,login,password } from "./iam-conformance";
import { client,knowledgeConformance } from "./knowledge-conformance";

it("preserves the shared knowledge lifecycle on the simulated server",async () => {
  const dir = await mkdtemp(join(tmpdir(),"ac-m63-memory-")), path = join(dir,"identity.json");
  try {
    await createBootstrap({ path,email,displayName: "Operator",password,clock: { now: () => new Date() },hasher: new ScryptPasswordHasher() });
    const app = buildServer(undefined,{ identityPath: path });
    try {
      await knowledgeConformance(app);
      const call = client(app,await login(app)),{ jp } = await createIngestionFixture(call);
      const failed = await canonicalFailure(call,jp);
      const retried = apiContract.retryIngestionJob.responses[200].parse(await call("retryIngestionJob",jp,{})).data;
      expect(retried).toMatchObject({ attempt: 2,snapshotIds: failed.snapshotIds,sourceId: failed.sourceId });
      await call("runIngestionJob",jp,{});
    } finally { vi.restoreAllMocks(); await app.close(); }
  } finally { await rm(dir,{ recursive: true,force: true }); }
},30000);

it("enforces the shared publication transition cases in memory",async () => {
  const dir = await mkdtemp(join(tmpdir(),"ac-m63-review-")),path = join(dir,"identity.json");
  const commit = InMemoryPlatformStore.prototype.commitReview;
  const spy = vi.spyOn(InMemoryPlatformStore.prototype,"commitReview").mockImplementation(function(this: InMemoryPlatformStore,input,clock) {
    const snapshot = async () => structuredClone({
      documents: await this.knowledge.listDocuments(input.previousDocument.workspaceId),
      reviews: await this.publication.listReviews(input.previousDocument.workspaceId),
      publications: await this.publication.listPublications(input.previousDocument.workspaceId,input.previousDocument.id)
    });
    return checkReviewCommand(input,c => commit.call(this,c,clock),snapshot);
  });
  try {
    await createBootstrap({ path,email,displayName: "Operator",password,clock: { now: () => new Date() },hasher: new ScryptPasswordHasher() });
    const app = buildServer(undefined,{ identityPath: path });
    try { await publicationJourney(app); } finally { await app.close(); }
  } finally { spy.mockRestore(); await rm(dir,{ recursive: true,force: true }); }
},30000);
