import { describe, expect, it, vi } from "vitest";
import { awsAccessProfile, awsLambdaId } from "@agentcontext/domain";
import { createDemoRuntime, demoOrganisation } from "./index";
import type { AwsConnectionIdentity } from "@agentcontext/ports";

const ws = "workspace-platform", cloud = "workspace-cloud", seed = "connector-northstar-aws";
const admin = { organisationId: demoOrganisation.id, principalId: "user-olivia", requestId: "aws-test" };
const owner = { ...admin, principalId: "user-daniel" }, editor = { ...admin, principalId: "user-alex" };
const settings = { name: "Second synthetic account", partition: "aws", accountId: "000000000001", accessProfile: awsAccessProfile,
  enabledRegions: ["eu-west-1", "us-east-1"] };
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}
async function fixture() {
  let now = Date.UTC(2026, 0, 1), ids = 0;
  const delays: number[] = [];
  const hasher = { hash: async (s: string) => s, verify: async (s: string, hash: string) => s === hash };
  const runtime = await createDemoRuntime({ clock: { now: () => new Date(now) }, hasher, tokens: { ...hasher, issue: async () => { throw new Error("Unused session issuer"); } },
    syntheticExternalId: () => "synthetic-trust-" + ++ids,
    executionScheduler: { schedule(ms, cb) { delays.push(ms); now += ms; queueMicrotask(cb); return () => {}; } } });
  const state = runtime.state, service = state.awsConnectors, provider = state.awsProvider, store = state.awsRepository;
  const create = () => service.create(admin, null, settings);
  const verify = (id: string) => service.operate(admin, null, id, { operation: "verify", expectedRevision: store.get(id)!.accessRevision });
  const change = (id: string, operation: string) => service.operate(admin, null, id, { operation, expectedRevision: store.get(id)!.accessRevision });
  const independent = () => state.workspaces.update(owner, ws, { name: "Independent operations", description: "", connectorAccessMode: "independent" });
  return { runtime, state, service, provider, store, delays, create, verify, change, independent, advance: (ms: number) => { now += ms; } };
}

describe("M3.8 simulated AWS configuration and verification", () => {
  it.each([
    [{ accountId: 123456789012 }, "INVALID_ACCOUNT"], [{ accountId: "123" }, "INVALID_ACCOUNT"],
    [{ partition: "aws-cn" }, "UNSUPPORTED_PARTITION"], [{ enabledRegions: [] }, "INVALID_REGION"],
    [{ enabledRegions: ["moon-1"] }, "INVALID_REGION"], [{ enabledRegions: ["eu-west-1", "eu-west-1"] }, "INVALID_REGION"],
    [{ accessProfile: "write" }, "INVALID_CONNECTOR_CONFIGURATION"], [{ sessionToken: "synthetic" }, "INVALID_CONNECTOR_CONFIGURATION"],
    [{ roleArn: "caller-supplied" }, "INVALID_CONNECTOR_CONFIGURATION"]
  ] as const)("rejects unsupported configuration %j", async (input, reason) => {
    const { service, store } = await fixture(), before = store.revision();
    await expect(service.create(admin, null, { ...settings, ...input })).rejects.toThrow(reason);
    expect(store.revision()).toBe(before);
  });

  it("has one atomic winner for concurrent setup, stable pending instructions and a distinct disabled replacement", async () => {
    const { create, change, verify, service } = await fixture();
    const results = await Promise.allSettled([create(), create()]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")?.reason.message).toBe("DUPLICATE_CONNECTOR");
    const r = (await service.listManaged(admin)).find(r => r.id !== seed)!;
    const pending = await service.inspect(admin, null, r.id);
    expect(pending).toMatchObject({ status: "pending_setup", accountId: "000000000001", accessRevision: 1, configurationRevision: 1,
      setup: { simulated: true, stackRegion: "eu-west-1" } });
    expect(await service.inspect(admin, null, r.id)).toEqual(pending);
    expect((await verify(r.id)).setup).toEqual(pending.setup);
    expect((await change(r.id, "disable")).status).toBe("disabled");
    const replacement = await create();
    expect(replacement.setup.externalId).not.toEqual(pending.setup.externalId);
    expect(replacement.setup.expectedRoleArn).not.toEqual(pending.setup.expectedRoleArn);
    await expect(change(r.id, "reactivate")).rejects.toThrow("DUPLICATE_CONNECTOR");
    expect((await service.inspect(admin, null, r.id)).status).toBe("disabled");
  });

  it.each([
    ["WRONG_ACCOUNT", { accountId: "111111111111" }], ["WRONG_ROLE", { roleArn: "synthetic-other-role" }],
    ["EXTERNAL_ID_MISMATCH", { externalIdAccepted: false }], ["WRONG_OWNER", { connectorId: "other" }],
    ["UNSUPPORTED_PARTITION", { partition: "aws-cn" }], ["WRONG_PROFILE", { profile: "another" }],
    ["EXPIRED", { expiresAt: 0 }], ["INVALID_RESPONSE", { accountId: "malformed" }]
  ] as const)("refuses %s identity before regional probing", async (reason, override) => {
    const { create, provider, verify, service } = await fixture(), pending = await create();
    const original = provider.identity.bind(provider), scan = vi.spyOn(provider, "inspectRegion");
    vi.spyOn(provider, "identity").mockImplementationOnce(async config => {
      const res = await original(config);
      return res.ok ? { ok: true, value: { ...res.value, ...override } as AwsConnectionIdentity } : res;
    });
    expect(await verify(pending.id)).toMatchObject({ status: "disconnected", verificationReason: reason, inventory: [] });
    expect(scan).not.toHaveBeenCalled();
    expect((await service.discover(owner, ws)).map(r => r.id)).not.toContain(pending.id);
    expect(await verify(pending.id)).toMatchObject({ status: "connected", setup: pending.setup });
  });
  it.each([["wrong-account", "WRONG_ACCOUNT"], ["wrong-role", "WRONG_ROLE"], ["external-id", "EXTERNAL_ID_MISMATCH"],
    ["expired", "EXPIRED"], ["malformed", "INVALID_RESPONSE"], ["disconnected", "DISCONNECTED"]] as const)(
    "reproduces the provider-side %s scenario without caller-controlled evidence", async (kind, reason) => {
      const { create, provider, verify } = await fixture(), r = await create();
      provider.script(r.id, [{ stage: "identity", kind }]);
      expect(await verify(r.id)).toMatchObject({ status: "disconnected", verificationReason: reason, inventory: [] });
    });
  it("recovers from propagation within the same verification and records optional denied probes", async () => {
    const { create, provider, verify, delays } = await fixture(), r = await create();
    provider.script(r.id, [{ stage: "identity", kind: "propagation" },
      { stage: "region", region: "us-east-1", kind: "insufficient-permissions", capability: "cloudwatch:logs" }]);
    const verified = await verify(r.id);
    expect(delays).toEqual([25]);
    expect(verified.status).toBe("connected");
    expect(verified.probes).toContainEqual(expect.objectContaining({ region: "us-east-1", capability: "cloudwatch:logs", outcome: "insufficient_permissions" }));
    expect(verified.inventory.filter(r => r.region === "us-east-1").every(r => !r.capabilities.includes("cloudwatch:logs"))).toBe(true);
  });
  it("requires an independent provider-side installation for the account", async () => {
    const { service, verify } = await fixture();
    const pending = await service.create(admin, null, { ...settings, accountId: "222222222222" });
    expect(await verify(pending.id)).toMatchObject({ status: "disconnected", verificationReason: "DISCONNECTED" });
  });

  it("bounds retryable propagation to three attempts, preserving configuration for manual retry", async () => {
    const { provider, create, delays, verify } = await fixture(), r = await create();
    const identity = vi.spyOn(provider, "identity").mockResolvedValue({ ok: false, reason: "PROPAGATION_DELAY" });
    expect(await verify(r.id)).toMatchObject({ status: "disconnected", verificationReason: "PROPAGATION_DELAY" });
    expect(identity).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([25, 50]);
    identity.mockRestore();
    expect(await verify(r.id)).toMatchObject({ id: r.id, status: "connected", setup: r.setup, configurationRevision: 1 });
  });

  it.each(["required probe", "optional logs", "missing probe", "foreign inventory", "wrong region", "unsupported region"] as const)(
    "constrains verified regional inventory on %s", async fault => {
      const { create, provider, verify } = await fixture(), r = await create();
      const inspect = provider.inspectRegion.bind(provider);
      vi.spyOn(provider, "inspectRegion").mockImplementation(async (id, region) => {
        const result = await inspect(id, region);
        if (!result.ok || region !== "us-east-1") return result;
        const scan = result.value;
        if (fault === "unsupported region") return { ok: false, reason: "UNSUPPORTED_REGION" };
        if (fault === "foreign inventory") return { ok: true, value: { ...scan, resources: scan.resources.map(r => ({ ...r, accountId: "111111111111" })) } };
        if (fault === "wrong region") return { ok: true, value: { ...scan, region: "eu-west-1" } };
        if (fault === "missing probe") return { ok: true, value: { ...scan, probes: scan.probes.filter(p => p.capability !== "lambda:inventory") } };
        return { ok: true, value: { ...scan, probes: scan.probes.map(p => p.capability === (fault === "optional logs" ? "cloudwatch:logs" : "cloudwatch:metrics") ?
          { ...p, outcome: "insufficient_permissions", reason: "INSUFFICIENT_PERMISSIONS" } : p) } };
      });
      const out = await verify(r.id);
      if (fault === "optional logs") {
        expect(out.status).toBe("connected");
        expect(out.inventory.find(row => row.region === "us-east-1")?.capabilities).toContain("cloudwatch:metrics");
        expect(out.inventory.filter(row => row.region === "us-east-1").every(row => !row.capabilities.includes("cloudwatch:logs"))).toBe(true);
      } else {
        expect(out.status).not.toBe("connected");
        expect(out.inventory).toEqual([]);
        if (fault === "required probe" || fault === "missing probe") expect(out.status).toBe("insufficient_permissions");
      }
    });

  it.each(["disable before identity", "disable after identity", "configure", "reset", "IAM invalidation"] as const)(
    "fences an outstanding verification across %s", async fault => {
      const { create, provider, verify, service, store, state, runtime, change } = await fixture(), r = await create();
      const entered = latch(), resume = latch();
      if (fault === "disable before identity") {
        const identity = provider.identity.bind(provider);
        vi.spyOn(provider, "identity").mockImplementationOnce(async config => { entered.open(); await resume.wait; return identity(config); });
      } else {
        const inspect = provider.inspectRegion.bind(provider);
        vi.spyOn(provider, "inspectRegion").mockImplementationOnce(async (...args) => { entered.open(); await resume.wait; return inspect(...args); });
      }
      const work = verify(r.id);
      await entered.wait;
      try {
        expect(store.get(r.id)?.status).toBe("verifying");
        await expect(verify(r.id)).rejects.toThrow("INVALID_TRANSITION");
        if (fault.startsWith("disable")) await change(r.id, "disable");
        if (fault === "configure") await service.operate(admin, null, r.id, { operation: "configure",
          expectedRevision: store.get(r.id)!.accessRevision, settings: { name: "Edited setup", enabledRegions: ["us-west-2"] } });
        if (fault === "reset") await runtime.reset();
        if (fault === "IAM invalidation") await state.governance.updateConnectorPolicy(admin, { expectedAllowIndependentConnectors: true, allowIndependentConnectors: false });
      } finally { resume.open(); }
      await expect(work).rejects.toThrow(fault === "reset" ? "PREVIOUS_GENERATION" : fault === "IAM invalidation" ? "STALE_AUTHORITY" : "STALE_VERIFICATION");
      if (fault === "reset") expect(runtime.state.awsRepository.get(r.id)).toBeNull();
      else expect(store.get(r.id)?.status).toBe(fault === "configure" ? "pending_setup" : fault === "IAM invalidation" ? "disconnected" : "disabled");
    });

  it("requires fresh verification on reactivation, disconnection and region changes", async () => {
    const { create, verify, service, change } = await fixture(), r = await create();
    let active = await verify(r.id);
    expect(active.inventory.map(r => r.name)).toEqual(["checkout", "payments", "order-processing", "notification"]);
    await change(r.id, "disconnect"); await change(r.id, "disable");
    await expect(verify(r.id)).rejects.toThrow("INVALID_TRANSITION");
    expect((await change(r.id, "reactivate")).eligibility).toBe("unavailable");
    const configured = await service.operate(admin, null, r.id, { operation: "configure", expectedRevision: active.accessRevision + 3,
      settings: { name: "West only", enabledRegions: ["us-west-2"] } });
    expect(configured.configurationRevision).toBe(2);
    active = await verify(r.id);
    expect(active.inventory.map(r => r.region)).toEqual(["us-west-2"]);
    expect(active.probes.every(p => p.configurationRevision === 2)).toBe(true);
  });
});

describe("M3.8 connector scope, sharing and discovery", () => {
  it.each(["workspace-role", "temporary-session"] as const)("enforces ownership, policy and expiry for %s", async authentication => {
    const { service, state, independent, advance, store } = await fixture();
    const input = { ...settings, authentication };
    await expect(service.create(owner, ws, input)).rejects.toThrow();
    await independent();
    await expect(service.create(editor, ws, input)).rejects.toThrow();
    const r = await service.create(owner, ws, input);
    const connected = await service.operate(owner, ws, r.id, { operation: "verify", expectedRevision: 1 });
    expect(connected).toMatchObject({ status: "connected", authentication, setup: { externalId: null, stackName: null } });
    expect((await service.discover(editor, ws)).map(c => c.id)).toEqual([r.id]);
    expect(await service.discover(owner, cloud)).toEqual([]);
    await expect(service.inspect(owner, cloud, r.id)).rejects.toThrow();
    await state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
    await expect(service.create(owner, ws, input)).rejects.toThrow();
    expect(await service.inspect(owner, ws, r.id)).toMatchObject({ status: "connected", eligibility: "policy-blocked" });
    expect(await service.discover(editor, ws)).toEqual([]);
    await state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: true, expectedAllowIndependentConnectors: false });
    if (authentication === "temporary-session") {
      const before = store.revision();
      advance(3_600_000);
      expect(await service.discover(owner, ws)).toEqual([]);
      expect(store.revision()).toBeGreaterThan(before);
      expect(store.get(r.id)?.verificationReason).toBe("EXPIRED");
    }
  });

  it("reuses one role, installation and connector across twenty members, two workspaces and two profiles", async () => {
    const { service, state } = await fixture();
    const original = await service.inspect(admin, null, seed);
    const scope = { providerResourceId: awsLambdaId(original.accountId, "us-east-1", "notification"),
      region: "us-east-1", capabilities: ["lambda:inventory"] };
    await service.share(admin, seed, { status: "active", workspaceId: cloud, expectedRevision: 0, resources: [scope] });
    const account = (await state.identity.accounts.findById(editor.principalId))!;
    for (let i = 0; i < 20; i++) {
      const user = { ...account.user, id: "reuse-" + i, email: "reuse-" + i + "@example.test" };
      expect(await state.identity.accounts.create({ user, credential: { ...account.credential, userId: user.id } })).toBe(true);
      const workspace = i % 2 === 0 ? ws : cloud;
      await state.workspaces.addMember(admin, workspace, user.email, "editor");
      const actor = { ...owner, principalId: user.id };
      const visible = await service.discover(actor, workspace);
      expect(visible).toHaveLength(1);
      expect(visible[0]?.id).toBe(seed);
      expect(visible[0]?.resources).toEqual(workspace === cloud ? [scope] : original.shares[0]!.resources);
      if (workspace === ws) {
        const snapshot = await state.compositionValidator.pin(i % 4 === 0 ? "agent-lambda-investigator" : "agent-lambda-scout", ws, actor);
        expect(snapshot.connectorBindings[0]?.connectorId).toBe(seed);
      }
    }
    expect(await service.listManaged(admin)).toHaveLength(1);
    expect((await service.inspect(admin, null, seed)).setup).toEqual(original.setup);
  });

  it("rejects cross-organisation and Independent share targets, inactive identities and resource-specific management denies", async () => {
    const { service, state, independent, store } = await fixture();
    const input = { status: "active", workspaceId: cloud, expectedRevision: 0, resources: store.get(seed)!.shares[0]!.resources };
    await expect(service.share({ ...admin, organisationId: "foreign" }, seed, input)).rejects.toThrow();
    await expect(service.share(admin, seed, { ...input, workspaceId: "workspace-checkout" })).rejects.toThrow();
    await expect(service.discover({ ...editor, principalId: "user-suspended" }, ws)).rejects.toThrow();
    await independent();
    await expect(service.share(admin, seed, { ...input, workspaceId: ws })).rejects.toThrow();
    const r = await service.create(owner, ws, { ...settings, authentication: "workspace-role" });
    await state.resourceGrants.add(owner, ws, { resourceType: "connector", resourceId: r.id, actions: ["connector:update"],
      effect: "deny", subjectType: "user", subjectId: owner.principalId, expiresAt: null });
    await expect(service.operate(owner, ws, r.id, { operation: "verify", expectedRevision: 1 })).rejects.toThrow();
    expect(store.get(r.id)?.accessRevision).toBe(1);
  });

  it("rejects a composition pin if access changes after the scoped storage read", async () => {
    const { service, state, store } = await fixture(), dir = state.compositionConnectors;
    const read = dir.listSharedResources.bind(dir);
    vi.spyOn(dir, "listSharedResources").mockImplementationOnce(async (...args) => {
      const rows = await read(...args);
      await service.share(admin, seed, { status: "revoked", workspaceId: ws, expectedRevision: store.get(seed)!.shares[0]!.revision });
      return rows;
    });
    await expect(state.compositionValidator.pin("agent-lambda-investigator", ws, owner)).rejects.toThrow();
  });

  it("admits one concurrent share update and preserves the exact prior scope in its audit history", async () => {
    const { service, store } = await fixture(), prior = store.get(seed)!.shares[0]!;
    const row = prior.resources[0]!;
    const updates = await Promise.allSettled((["lambda:inventory", "cloudwatch:metrics"] as const).map(capability =>
      service.share(admin, seed, { workspaceId: ws, status: "active", expectedRevision: prior.revision,
        resources: [{ ...row, capabilities: [capability] }] })));
    expect(updates.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(updates.find(r => r.status === "rejected")?.reason.message).toBe("STALE_SHARE_REVISION");
    const current = store.get(seed)!.shares[0]!;
    expect(current).toMatchObject({ id: prior.id, revision: prior.revision + 1 });
    expect(current.resources[0]?.capabilities).toHaveLength(1);
    expect(store.shareHistory(prior.id)).toEqual([prior, current]);
    expect((await service.discover(editor, ws))[0]!.resources).toEqual(current.resources);
  });

  it("denies an in-flight disclosure if its share is withdrawn after evaluating connector-read", async () => {
    const { service, store, state } = await fixture(), iam = state.authorisation;
    const evaluate = iam.evaluateWithValidity.bind(iam);
    vi.spyOn(iam, "evaluateWithValidity").mockImplementation(async req => {
      const access = await evaluate(req);
      if (req.action === "connector:read") {
        await service.share(admin, seed, { workspaceId: ws, expectedRevision: store.get(seed)!.shares[0]!.revision, status: "revoked" });
      }
      return access;
    });
    await expect(service.discover(editor, ws)).rejects.toThrow("STALE_ACCESS_REVISION");
  });

  it("rejects unsafe revision advancement and audit persistence failure atomically", async () => {
    const { create, service, state, store } = await fixture(), before = store.revision();
    const audit = vi.spyOn(state.identity, "commitAwsConnectorEvent").mockImplementationOnce(() => { throw new Error("Audit unavailable"); });
    await expect(create()).rejects.toThrow("Audit unavailable");
    expect(store.list(admin.organisationId)).toHaveLength(1);
    expect(store.revision()).toBe(before);
    audit.mockRestore();
    const record = await service.inspect(admin, null, seed);
    const original = store.get(seed)!;
    // Inject an exhausted store counter. The attempted mutation must leave the whole record unchanged.
    Reflect.set(store, "version", Number.MAX_SAFE_INTEGER);
    await expect(service.operate(admin, null, seed, { operation: "disable", expectedRevision: record.accessRevision })).rejects.toThrow("REVISION_EXHAUSTED");
    expect(store.get(seed)).toEqual(original);
  });

  it("scopes discovery to actual tuples and conceals unshared resources, setup, account summaries and counts", async () => {
    const { service, store, state } = await fixture();
    const r = await service.inspect(admin, null, seed);
    const share = r.shares[0]!;
    const scope = { providerResourceId: awsLambdaId(r.accountId, "us-east-1", "order-processing"), region: "us-east-1", capabilities: ["cloudwatch:metrics"] };
    for (const row of [{ ...scope, region: "eu-west-1" }, { ...scope, providerResourceId: awsLambdaId(r.accountId, "us-east-1", "notification") },
      { ...scope, providerResourceId: awsLambdaId("000000000001", "us-east-1", "order-processing") }]) {
      await expect(service.share(admin, seed, { workspaceId: cloud, status: "active", expectedRevision: 0, resources: [row] })).rejects.toThrow("RESOURCE_OUTSIDE_SCOPE");
    }
    await expect(service.share(owner, seed, { workspaceId: cloud, status: "active", expectedRevision: 0, resources: [scope] })).rejects.toThrow();
    const extra = await service.share(admin, seed, { workspaceId: cloud, status: "active", expectedRevision: 0, resources: [scope] });
    expect((await service.discover(editor, cloud))[0]?.resources).toEqual([scope]);
    expect((await service.discover(editor, ws))[0]?.resources[0]?.providerResourceId).toBe(share.resources[0]?.providerResourceId);
    expect(await service.discover(owner, "workspace-restricted")).toEqual([]);
    const before = store.revision();
    await expect(service.share(admin, seed, { workspaceId: cloud, status: "revoked", expectedRevision: 0 })).rejects.toThrow();
    expect(store.revision()).toBe(before);
    const revoked = await service.share(admin, seed, { workspaceId: cloud, status: "revoked", expectedRevision: extra.revision });
    expect(revoked).toMatchObject({ id: extra.id, resources: extra.resources, revision: 2 });
    expect(store.shareHistory(extra.id)).toEqual([extra, revoked]);
    expect(await service.discover(editor, cloud)).toEqual([]);
    await state.resourceGrants.add(owner, ws, { resourceType: "connector", resourceId: seed, actions: ["connector:read"],
      effect: "deny", subjectType: "user", subjectId: editor.principalId, expiresAt: null });
    expect(await service.discover(editor, ws)).toEqual([]);
    const json = JSON.stringify(await service.discover(owner, ws));
    expect(json).not.toMatch(/externalId|accountId|roleArn|setup|stackName|authentication|payments|notification|count":/i);
    await expect(service.discover({ ...editor, organisationId: "foreign" }, ws)).rejects.toThrow();
    await expect(service.inspect(editor, null, seed)).rejects.toThrow();
    await state.workspaces.removeMember(owner, ws, "membership-workspace-platform-alex");
    await expect(service.discover(editor, ws)).rejects.toThrow();
    const audit = JSON.stringify(await state.identity.audit.listByOrganisation(admin.organisationId));
    expect(audit).toContain("SHARE_REVOKED"); expect(audit).not.toContain(r.setup.externalId!);
  });
});
