import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { advanceWorkspaceRevision, KnowledgeRequest, MongoKnowledgeSources, type ManagedSourceFixture } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor,clock,timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { bootstrap,counts,latch,options } from "./iam-fixture";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";

it("fences exact managed resources and a racing share withdrawal before snapshot installation",async () => {
  const f = await testDatabase();
  const fixtures: ManagedSourceFixture[] = (["github","confluence","jira"] as const).map(provider => ({
    installationId: "controlled-"+provider,expiresAt: clock.now().getTime()+90000,
    connector: { id: "connector-"+provider,workspaceId: null,ownership: { type: "organisation",organisationId: actor.organisationId },
      provider,configuration: { accountLabel: "Synthetic" },name: "Controlled "+provider,credentialReference: null,
      createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp,status: "active" }
  }));
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: { managedSources: fixtures } });
    try {
      const call = client(host.app,await login(host.app));
      const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
        type: "knowledge",name: "Managed evidence",description: "",connectorAccessMode: "managed" },201)).data.id;
      const scope = { organisationId: actor.organisationId,workspaceId: ws }, p = { id: ws };
      for (const fixture of fixtures) {
        const { provider,id } = fixture.connector;
        const member = { provider,connectorId: id,region: null,providerResourceId: provider === "github" ? "repo-checkout" :
          provider === "jira" ? "project-checkout" : "tree:page-checkout-architecture",kind: provider === "github" ? "repository" : provider === "jira" ? "project" : "page-tree" };
        await f.db.collection("connector_activations").insertOne({ ...scope,id,schemaVersion: 1,revision: 1,status: "active",mode: "managed",
          originId: fixture.installationId,resources: [{ member,capabilities: ["read"] }] });
        await f.db.collection("connector_shares").insertOne({ ...scope,id: "share-"+id,schemaVersion: 1,revision: 1,connectorId: id,status: "active" });
      }
      const git = { type: "git",name: "Git",connectorId: fixtures[0]!.connector.id,
        configuration: { repository: "repo-checkout",branch: "main",directory: "",filePaths: [],extensions: [] } };
      const confluence = { type: "confluence",name: "Pages",connectorId: fixtures[1]!.connector.id,
        configuration: { pageUrl: null,space: null,pageId: "page-checkout-architecture",includeChildren: true } };
      const jira = { type: "jira",name: "Tickets",connectorId: fixtures[2]!.connector.id,
        configuration: { project: "project-checkout",issue: null,jql: null,issueType: null } };
      for (const input of [git,confluence,jira]) {
        const source = apiContract.createSource.responses[201].parse(await call("createSource",p,input,201)).data;
        const sp = { ...p,sourceId: source.id };
        const permission = { userId: actor.principalId,resourceType: "knowledge-source",resourceId: source.id,action: "knowledge:read" };
        expect(apiContract.evaluatePermission.responses[200].parse(await call("evaluatePermission",p,permission)).data.allowed).toBe(true);
        const result = apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data;
        expect(result.snapshots.length).toBe(input.type === "git" ? 2 : 1);
        expect(result.snapshots.every(s => s.metadata.resourceId === input.connectorId && s.metadata.managedResourceId)).toBe(true);
        if (input === git) {
          const entered = latch(), resume = latch(), original = MongoKnowledgeSources.prototype.commitSourceSync;
          vi.spyOn(MongoKnowledgeSources.prototype,"commitSourceSync").mockImplementationOnce(async function(this: MongoKnowledgeSources,c) {
            entered.release(); await resume.wait; return original.call(this,c);
          });
          const job = { ...p,jobId: result.job!.id },stageEntered = latch(),stageResume = latch();
          const update = MongoKnowledgeSources.prototype.updateJob;
          vi.spyOn(MongoKnowledgeSources.prototype,"updateJob").mockImplementation(async function(this: MongoKnowledgeSources,...args) {
            if (args[1].currentStage === "analysing") { stageEntered.release(); await stageResume.wait; }
            return update.apply(this,args);
          });
          const processing = call("runIngestionJob",job,{},409);
          await Promise.race([stageEntered.wait,processing.then(() => { throw new Error("Missing stage barrier"); })]);
          const race = call("syncSource",sp,{},409);
          try {
            await entered.wait;
            await f.runtime.transaction("test-share-withdraw",async tx => {
              const mode = await tx.collection("workspace_modes").findOne(scope);
              await tx.collection("connector_shares").updateOne({ ...scope,connectorId: git.connectorId },{ $set: { status: "revoked" },$inc: { revision: 1 } });
              await advanceWorkspaceRevision(tx,scope,"dependencyRevision",Number(mode!.dependencyRevision));
            });
          } finally { resume.release(); stageResume.release(); }
          await Promise.all([race,processing]);
          expect(await f.db.collection("knowledge_jobs").findOne({ id: job.jobId })).toMatchObject({ value: { status: "running",currentStage: "extracting" } });
          expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(0);
          await counts(f,{ knowledge_job_evidence: 0 });
          await counts(f,{ knowledge_snapshots: 2,knowledge_jobs: 1,source_binding_versions: 2 });
          await call("listSourceSnapshots",sp,undefined,404);
          await call("evaluatePermission",p,permission,404);
        }
      }
      await call("createSource",p,{ ...confluence,configuration: { ...confluence.configuration,includeChildren: false } },404);
    } finally { vi.restoreAllMocks(); await host.close(); }
  } finally { await f.close(); }
},30000);

it("recovers a lost acknowledgement and rejects changed payloads, expired authority and partial writes",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const config = { ...testSettings(f.database),appName: "m63-ack",retries: 0 };
    let now = clock.now().getTime();
    const host = await openDurableIam(config,{ ...options,clock: { now: () => new Date(now) },knowledge: {} });
    try {
      const headers = await login(host.app),call = client(host.app,headers);
      const workspace = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
        type: "knowledge",name: "Recovery",description: "" },201)).data;
      const p = { id: workspace.id }, keyed = { ...headers,"idempotency-key": "original-create" };
      const input = { title: "Original",content: "Private note",tags: [] };
      const original = KnowledgeRequest.prototype.commit;
      const admin = f.db.admin();
      vi.spyOn(KnowledgeRequest.prototype,"commit").mockImplementationOnce(async function(this: KnowledgeRequest,...args) {
        await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { appName: config.appName,
          failCommands: ["commitTransaction"],writeConcernError: { code: 64,errmsg: "lost acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
        return original.apply(this,args);
      });
      const note = apiContract.createQuickNote.responses[201].parse(await client(host.app,keyed)("createQuickNote",p,input,201)).data;
      const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
      try {
        expect(apiContract.createQuickNote.responses[201].parse(await client(other.app,keyed)("createQuickNote",p,input,201)).data).toEqual(note);
        await client(other.app,keyed)("createQuickNote",p,{ ...input,content: "Changed" },409);
        await counts(f,{ knowledge_notes: 1,knowledge_receipts: 1 });
        expect(await f.db.collection("audit_events").countDocuments({ action: "quick-note:create" })).toBe(1);
        const expiresAt = now+1000;
        await call("createResourceGrant",p,{ subjectType: "user",subjectId: actor.principalId,resourceType: "quick-note",
          resourceId: note.id,actions: ["knowledge:update"],effect: "allow",expiresAt: new Date(expiresAt).toISOString() },201);
        const entered = latch(),resume = latch();
        vi.spyOn(KnowledgeRequest.prototype,"commit").mockImplementationOnce(async function(this: KnowledgeRequest,...args) {
          entered.release(); await resume.wait; return original.apply(this,args);
        });
        const expired = host.app.inject({ method: "PATCH",url: apiContract.updateQuickNote.path.replace(":id",p.id).replace(":noteId",note.id),
          headers,payload: { ...input,expectedVersion: 1 } }).then(response => response.statusCode);
        try { await entered.wait; now = expiresAt; } finally { resume.release(); }
        expect(await expired).toBe(404);
        expect(await f.db.collection("knowledge_notes").findOne({ id: note.id })).toMatchObject({ revision: 1,value: note });
        await counts(f,{ knowledge_receipts: 1 });
        const collection = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{ name: "Records",description: "",tags: [] },201)).data;
        await f.db.command({ collMod: "knowledge_revisions",validator: { "value.revisionNumber": { $lt: 1 } } });
        const promote = await host.app.inject({ method: "POST",url: apiContract.promoteQuickNote.path.replace(":id",p.id).replace(":noteId",note.id),
          headers,payload: { collectionId: collection.id,expectedVersion: 1,slug: "note" } });
        expect(promote.statusCode).toBeGreaterThanOrEqual(400);
        await counts(f,{ knowledge_documents: 0,knowledge_revisions: 0,knowledge_notes: 1,knowledge_receipts: 2 });
        expect(await f.db.collection("audit_events").countDocuments({ action: "quick-note:promote" })).toBe(0);
      } finally { await other.close(); }
    } finally {
      vi.restoreAllMocks();
      await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
      await host.close();
    }
  } finally { await f.close(); }
},30000);
