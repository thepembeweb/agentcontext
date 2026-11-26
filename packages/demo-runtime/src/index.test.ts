import { describe, expect, it } from "vitest";
import type { DurableIdentityRepository, DurableIdentityState, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, demoOrganisation, demoPassword, demoScenarios, demoUsers } from "./index";

const clock = { now: () => new Date("2026-01-02T00:00:00.000Z") };
const hasher: PasswordHasher = {
  hash: async (value) => `synthetic-hash:${value}`,
  verify: async (value, hash) => hash === `synthetic-hash:${value}`
};
let sequence = 0;
const tokens: SessionTokenProvider = {
  issue: async () => {
    sequence += 1;
    const token = `synthetic-token-${sequence}`;
    return { token, tokenHash: `synthetic-hash:${token}` };
  },
  hash: async (token) => `synthetic-hash:${token}`,
  verify: async (token, hash) => hash === `synthetic-hash:${token}`
};

describe("shared demo runtime", () => {
  it.each(["reset", "revoke", "permission", "expiry"] as const)("fences refinement when %s wins during execution", async (action) => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let now = clock.now();
    const runtime = await createDemoRuntime({ clock: { now: () => now }, hasher, tokens, refineryWorkflow: async (transition) => {
      markStarted();
      await gate;
      return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...actor, principalId: user.id };
    };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, authenticate);
    const execution = runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-checkout", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    await started;
    expect(await runtime.run(async () => "available", "workspace-checkout")).toBe("available");
    if (action === "reset") await runtime.run(() => runtime.reset());
    if (action === "revoke") await runtime.run(() => runtime.state.users.revokeSessions({ ...actor, principalId: "user-olivia" }, actor.principalId));
    if (action === "permission") await runtime.run(() => runtime.state.resourceGrants.add(actor, "workspace-checkout", {
      resourceType: "quick-note", resourceId: "note-checkout-retries", subjectType: "user", subjectId: actor.principalId,
      actions: ["knowledge:read"], effect: "deny", expiresAt: null
    }));
    if (action === "expiry") now = new Date("2026-01-03T00:00:00.000Z");
    release();
    await expect(execution).rejects.toThrow();
    expect(await runtime.state.identity.refinery.list("workspace-checkout")).toEqual([]);
  });

  it("does not commit an answer after its session is cancelled", async () => {
    let release!: () => void;
    let markStarted!: () => void;
    let block = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const runtime = await createDemoRuntime({ clock, hasher, tokens, refineryWorkflow: async (transition) => {
      if (block) { markStarted(); await gate; }
      return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...actor, principalId: user.id };
    };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, authenticate);
    const created = await runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-checkout", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    block = true;
    const answer = runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareAnswer(user, "workspace-checkout", created.session.id,
        { questionId: created.session.questions[0]!.id, text: "Additional context", expectedVersion: created.version }));
    await started;
    await runtime.run(() => runtime.state.refinery.cancel(actor, "workspace-checkout", created.session.id, created.version), "workspace-checkout");
    release();
    await expect(answer).rejects.toThrow("Refinement session or access changed");
    expect(await runtime.state.refinery.get(actor, "workspace-checkout", created.session.id))
      .toMatchObject({ session: { status: "cancelled", answers: [] } });
  });

  it.each(["cancel", "revoke", "permission", "reset"] as const)("fences ingestion when %s wins during extraction", async (action) => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    const id = sync.job.id;
    let checks = 0;
    let competing: Promise<unknown> | undefined;
    const execution = runtime.runIngestion("workspace-checkout", id, async (state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      checks++;
      if (checks === 3) {
        competing = action === "cancel"
          ? runtime.run(() => runtime.state.ingestion.cancel(actor, "workspace-checkout", id), "workspace-checkout")
          : action === "revoke"
            ? runtime.run(() => runtime.state.users.revokeSessions({ ...actor, principalId: "user-olivia" }, actor.principalId))
            : action === "permission"
              ? runtime.run(() => runtime.state.resourceGrants.add(actor, "workspace-checkout", {
                resourceType: "quick-note", resourceId: "note-checkout-retries", subjectType: "user", subjectId: actor.principalId,
                actions: ["knowledge:read"], effect: "deny", expiresAt: null
              }))
            : runtime.run(() => runtime.reset());
      }
      return { ...actor, principalId: user.id };
    });
    if (action === "cancel") {
      expect(await execution).toMatchObject({ status: "cancelled" });
      expect(await runtime.state.identity.ingestion.findOutput("workspace-checkout", id)).toBeNull();
    } else {
      await expect(execution).rejects.toThrow();
      expect(await runtime.state.identity.ingestion.findOutput("workspace-checkout", id)).toBeNull();
      if (action === "revoke" || action === "permission") expect(await runtime.state.identity.ingestion.findJob("workspace-checkout", id))
        .toMatchObject({ status: "failed" });
    }
    await competing;
  });

  it("runs distinct workspaces concurrently while preserving per-workspace order", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const events: string[] = [];
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => {
      events.push("first start");
      markStarted();
      await gate;
      events.push("first end");
    }, "workspace-a");
    await started;
    const same = runtime.run(async () => { events.push("same workspace"); }, "workspace-a");
    const other = runtime.run(async () => { events.push("other workspace"); }, "workspace-b");
    await other;
    expect(events).toEqual(["first start", "other workspace"]);
    release();
    await Promise.all([first, same]);
    expect(events).toEqual(["first start", "other workspace", "first end", "same workspace"]);
  });

  it("drains workspace work before reset and prevents new requests using old sessions", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
    const previousState = runtime.state;
    const events: string[] = [];
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => { markStarted(); await gate; events.push("workspace done"); }, "workspace-a");
    await started;
    const reset = runtime.run(async () => { events.push("reset"); await runtime.reset(); });
    const after = runtime.run(async () => {
      events.push("after reset");
      expect(runtime.state).not.toBe(previousState);
      await expect(runtime.state.authentication.authenticate(session.token)).rejects.toThrow("Invalid credentials or session");
    }, "workspace-b");
    await Promise.resolve();
    expect(events).toEqual([]);
    release();
    await Promise.all([first, reset, after]);
    expect(events).toEqual(["workspace done", "reset", "after reset"]);
  });

  it("orders session revocation between protected operations in different workspaces", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("jordan@example.test", demoPassword, "client", "request");
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => {
      await runtime.state.authentication.authenticate(session.token);
      markStarted();
      await gate;
    }, "workspace-platform");
    await started;
    const revoke = runtime.run(() => runtime.state.users.revokeSessions(actor, session.user.id));
    const after = runtime.run(() => runtime.state.authentication.authenticate(session.token), "workspace-checkout");
    release();
    await first;
    await revoke;
    await expect(after).rejects.toThrow("Invalid credentials or session");
  });

  it("releases both workspace and exclusive queues after failures", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const first = runtime.run(async () => { throw new Error("workspace failure"); }, "workspace-a");
    const exclusive = runtime.run(async () => { throw new Error("exclusive failure"); });
    const next = runtime.run(async () => "continued", "workspace-a");
    await expect(first).rejects.toThrow("workspace failure");
    await expect(exclusive).rejects.toThrow("exclusive failure");
    await expect(next).resolves.toBe("continued");
  });

  it("validates and seeds scoped memberships and an explicit resource denial", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("taylor@example.test", demoPassword, "client", "request");
    expect(session.user.id).toBe("user-taylor");
    expect(await runtime.state.authorisation.evaluate({
      principalId: session.user.id, organisationId: session.user.organisationId, workspaceId: "workspace-platform",
      action: "agent:read", resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" },
      requestId: "request"
    })).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(await runtime.state.workspaces.list({
      principalId: session.user.id, organisationId: session.user.organisationId, requestId: "request"
    })).toHaveLength(1);
  });

  it("resets mutable state and revokes sessions by replacing the in-memory state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const login = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
    await runtime.state.workspaces.create({
      principalId: login.user.id, organisationId: login.user.organisationId, requestId: "request"
    }, { name: "Temporary workspace", description: "", type: "agent" });
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(6);
    await runtime.reset();
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(5);
    await expect(runtime.state.authentication.authenticate(login.token)).rejects.toThrow("Invalid credentials or session");
  });

  it("validates and isolates seeded knowledge drafts across resets and workspaces", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const knowledge = runtime.state.identity.knowledge;
    const collections = await knowledge.listCollections("workspace-checkout");
    const documents = await knowledge.listDocuments("workspace-checkout");
    expect(collections).toHaveLength(1);
    expect(documents).toHaveLength(1);
    const collection = collections[0];
    const document = documents[0];
    if (!collection || !document) throw new Error("Missing knowledge fixtures");
    const revisions = await knowledge.listRevisions("workspace-checkout", document.id);
    const revision = revisions[0];
    if (!revision) throw new Error("Missing knowledge revision fixture");
    expect(document).toMatchObject({
      collectionId: collection.id, status: "draft", currentDraftRevisionId: revision.id, publishedRevisionId: null
    });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revision.markdown));
    expect(Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")).toBe(revision.contentHash);
    collection.tags.push("mutated");
    revision.provenance.push({ type: "inferred", referenceId: "mutated" });
    expect((await knowledge.findCollection("workspace-checkout", collection.id))?.tags).not.toContain("mutated");
    expect((await knowledge.listRevisions("workspace-checkout", document.id))[0]?.provenance).toEqual([]);
    expect(await knowledge.findDocument("workspace-engineering", document.id)).toBeNull();
    expect(await knowledge.listRevisions("workspace-engineering", document.id)).toEqual([]);
    await runtime.load("new-organisation");
    expect(await runtime.state.identity.knowledge.listCollections("workspace-checkout")).toEqual([]);
    await runtime.load("healthy");
    expect(await runtime.state.identity.knowledge.listDocuments("workspace-checkout")).toHaveLength(1);
  });

  it("loads each documented scenario and restores its fixture state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    expect(new Set(demoScenarios.map((scenario) => scenario.id)).size).toBe(7);
    for (const scenario of demoScenarios) {
      await runtime.load(scenario.id);
      expect(runtime.scenario).toBe(scenario.id);
      const owner = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
      const workspaces = await runtime.state.identity.workspaces.listByOrganisation(owner.user.organisationId);
      expect(workspaces).toHaveLength(scenario.id === "new-organisation" ? 0 : 5);
      if (scenario.id !== "new-organisation") {
        await expect(runtime.state.authentication.login("suspended@example.test", demoPassword, "suspended", "request"))
          .rejects.toThrow("Invalid credentials or session");
        const temporary = await runtime.state.authentication.login("temporary@example.test", demoPassword, "temporary", "request");
        expect(temporary.user.mustChangePassword).toBe(true);
        const actor = { principalId: "user-taylor", organisationId: owner.user.organisationId, requestId: "request" };
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-platform", action: "agent:read",
          resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-restricted", action: "agent:read",
          resource: { id: "agent-restricted-auditor", workspaceId: "workspace-restricted", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "NOT_A_MEMBER" });
      }
      await runtime.reset();
      expect(runtime.scenario).toBe(scenario.id);
      await expect(runtime.state.authentication.authenticate(owner.token)).rejects.toThrow("Invalid credentials or session");
    }
  });

  it("preserves owner credentials, ownership changes and audit events through demo reset", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    const runtime = await createDemoRuntime({
      clock, hasher, tokens, bootstrapOwner: {
        user, credential: {
          userId: user.id, passwordHash: await hasher.hash(demoPassword),
          passwordChangedAt: user.createdAt, credentialVersion: 1
        }
      }
    });
    const login = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    await runtime.state.authentication.changePassword(login.token, login.csrfToken, demoPassword, "synthetic-new-password", "request");
    const actor = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    await runtime.state.users.update(actor, user.id, { displayName: "Changed" });
    await expect(runtime.state.users.update(actor, user.id, { status: "disabled" })).rejects.toThrow("final active");
    await runtime.state.users.update(actor, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...actor, principalId: "user-alex" };
    await runtime.state.users.update(alex, user.id, { organisationRole: "organisation-member" });
    await runtime.reset();
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request")).rejects.toThrow("Invalid credentials or session");
    const restored = await runtime.state.authentication.login(user.email, "synthetic-new-password", "client", "request");
    expect(restored.user).toMatchObject({ displayName: "Changed", organisationRole: "organisation-member" });
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
    expect((await runtime.state.identity.audit.listByOrganisation(user.organisationId)).filter((event) => event.id.startsWith("owner-audit-")))
      .toHaveLength(3);
    await runtime.load("new-organisation");
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
  });

  it("rejects competing final-owner removals and leaves state unchanged on persistence failure", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    let snapshot: DurableIdentityState = {
      organisation: demoOrganisation, accounts: [{
        user, credential: { userId: user.id, passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
      }], ownershipAudit: []
    };
    let fail = false;
    const identities: DurableIdentityRepository = {
      load: async () => structuredClone(snapshot),
      save: async (next) => {
        if (fail) throw new Error("Injected persistence failure");
        snapshot = structuredClone(next);
      }
    };
    let now = "2026-01-02T00:00:00.000Z";
    const runtime = await createDemoRuntime({ clock: { now: () => new Date(now) }, hasher, tokens, identities });
    const olivia = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    const ephemeral = {
      user: { ...user, id: "user-ephemeral-owner", email: "ephemeral-owner@example.test" },
      credential: { userId: "user-ephemeral-owner", passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
    };
    await runtime.state.identity.accounts.create(ephemeral);
    await expect(runtime.state.users.update(olivia, user.id, { status: "suspended" })).rejects.toThrow("durable organisation owner");
    const session = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    fail = true;
    now = "2026-01-02T00:01:00.000Z";
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request", session.token))
      .rejects.toThrow("Injected persistence failure");
    expect((await runtime.state.identity.accounts.findById(user.id))?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    expect(snapshot.accounts[0]?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    await expect(runtime.state.authentication.changePassword(session.token, session.csrfToken, demoPassword, "new-synthetic-password", "request"))
      .rejects.toThrow("Injected persistence failure");
    await expect(runtime.state.authentication.authenticate(session.token)).resolves.toMatchObject({ id: user.id });
    expect(snapshot.accounts[0]?.credential.credentialVersion).toBe(1);
    await expect(runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" }))
      .rejects.toThrow("Injected persistence failure");
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-member");
    expect(snapshot.accounts).toHaveLength(1);
    fail = false;
    await runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...olivia, principalId: "user-alex" };
    const outcomes = await Promise.allSettled([
      runtime.state.users.update(olivia, user.id, { organisationRole: "organisation-member" }),
      runtime.state.users.update(alex, "user-alex", { organisationRole: "organisation-member" })
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(snapshot.accounts.filter(({ user: account }) => account.organisationRole === "organisation-owner" &&
      account.status === "active" && !account.mustChangePassword)).toHaveLength(1);
  });

  it("does not reuse a persisted provisioned user ID after reset", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const first = await runtime.state.workspaces.addMember(actor, "workspace-platform", "first@example.test", "viewer");
    await runtime.state.users.update(actor, first.user.id, { organisationRole: "organisation-owner" });
    await runtime.reset();
    const second = await runtime.state.workspaces.addMember(actor, "workspace-platform", "second@example.test", "viewer");
    expect(second.user.id).not.toBe(first.user.id);
    expect((await runtime.state.identity.accounts.findById(first.user.id))?.user.email).toBe("first@example.test");
  });

  it("restores fixture workspaces with a usable owner when a persistent fixture owner is suspended", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    await runtime.state.users.update(actor, "user-daniel", { organisationRole: "organisation-owner" });
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      await runtime.state.workspaces.addMember(actor, workspace, "olivia@example.test", "owner");
    }
    await runtime.state.users.update(actor, "user-daniel", { status: "suspended" });
    await runtime.reset();
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      expect((await runtime.state.identity.workspaces.findById(workspace))?.createdBy).toBe("user-olivia");
      expect(await runtime.state.identity.memberships.findByWorkspaceAndUser(workspace, "user-olivia"))
        .toMatchObject({ role: "owner", status: "active" });
    }
    expect((await runtime.state.identity.accounts.findById("user-daniel"))?.user.status).toBe("suspended");
  });
});

describe("browser demo cryptography", () => {
  it("hashes synthetic passwords with distinct salts and verifies opaque token hashes", async () => {
    const passwordHasher = new BrowserDemoPasswordHasher();
    const first = await passwordHasher.hash(demoPassword);
    const second = await passwordHasher.hash(demoPassword);
    expect(first).not.toBe(second);
    expect(first).not.toContain(demoPassword);
    expect(await passwordHasher.verify(demoPassword, first)).toBe(true);
    expect(await passwordHasher.verify("not-the-password", first)).toBe(false);
    expect(await passwordHasher.verify(demoPassword, "invalid")).toBe(false);
    const provider = new BrowserDemoTokenProvider();
    const token = await provider.issue();
    expect(token.tokenHash).not.toBe(token.token);
    expect(await provider.verify(token.token, token.tokenHash)).toBe(true);
    expect(await provider.verify("forged", token.tokenHash)).toBe(false);
  });
});
