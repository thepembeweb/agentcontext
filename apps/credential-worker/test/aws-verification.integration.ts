import { expect,it,vi } from "vitest";
import { IamState } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import { PersistenceError,type AwsOnboardingProvider } from "@agentcontext/adapters-mongodb";
import { clock,openChild,openFixture } from "./fixture";
import { awsSetupInput,awsSetupService } from "./aws-setup-fixture";
import { onboardingProvider } from "../src/aws-verification";
import { principal,verificationFixture,workloadId } from "./verification-fixture";

type Verify = AwsOnboardingProvider["verify"];
async function install(hook?: (stage: "after-assumption"|"before-commit", setupId: string) => Promise<void>) {
  const f = await openFixture();
  const peer = await openChild(f.database);
  let dispatches = 0,observations = 0;
  const verify: Verify = async (setup,external,id,current,signal) => {
    observations++;
    const fixture = verificationFixture(setup,external,clock), assume = fixture.transport.assume;
    fixture.transport.assume = async (...args) => {
      dispatches++;
      const result = await assume(...args);
      await hook?.("after-assumption",setup.id);
      return result;
    };
    const e = await onboardingProvider(fixture.transport,clock,principal,workloadId).verify(setup,external,id,current,signal);
    await hook?.("before-commit",setup.id);
    return e;
  };
  const verifier = { workloadRoleId: workloadId,verify };
  try {
    const service = await awsSetupService(f.runtime,undefined,undefined,undefined,verifier);
    const other = await awsSetupService(peer,undefined,undefined,undefined,verifier);
    const data = await service.setup.create(f.actor,{ ...awsSetupInput,logFunctions: ["checkout"] });
    await service.setup.template(f.actor,data.id,data.setupRevision);
    const ack = await service.setup.change(f.actor,data.id,{ operation: "acknowledge",expectedRevision: data.setupRevision });
    const command = { operation: "verify" as const,expectedRevision: ack.setupRevision,operationId: "verify-one" };
    return { ...f,service,other,ack,command,counts: () => ({ dispatches,observations }),close: async () => { await peer.close(); await f.close(); } };
  } catch (error) { await peer.close(); await f.close(); throw error; }
}

it("commits exact provider evidence once, recovers lost acknowledgement and preserves history after invalidation and retirement",async () => {
  const f = await install();
  try {
    const { ack,command } = f;
    vi.spyOn(f.service.setup,"inspect").mockRejectedValueOnce(new PersistenceError("unknown_outcome"));
    await expect(f.service.setup.change(f.actor,ack.id,command)).rejects.toMatchObject({ code: "unknown_outcome" });
    const result = await f.other.setup.change(f.actor,ack.id,command);
    expect(result.verification).toMatchObject({ state: "verified",activationEligible: true,evidence: { finding: "verified" } });
    expect(result.verification?.evidence?.regions.map(r => r.region)).toEqual(["af-south-1","us-east-1"]);
    expect(await f.other.setup.change(f.actor,ack.id,command)).toEqual(result);
    expect(f.counts()).toEqual({ observations: 1,dispatches: 3 });
    const credential = await f.db.collection("connector_credentials").findOne({ "binding.connectorId": ack.id });
    expect(credential).toMatchObject({ activeVersion: null,revision: 0 });
    const op = await f.db.collection("connector_credential_operations").findOne({ credentialId: credential?.credentialId });
    expect(op?.setupVerification.targets).toHaveLength(8);
    expect(await f.db.collection("connector_activations").countDocuments({ id: ack.id })).toBe(0);
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: ack.id })).toBe(0);
    const settings = { name: "renamed",logFunctions: result.logFunctions,enabledRegions: result.enabledRegions,stackRegion: result.stackRegion };
    const renamed = await f.other.setup.change(f.actor,ack.id,{ operation: "configure",expectedRevision: result.setupRevision,settings });
    expect(renamed.verification?.activationEligible).toBe(true);
    const edited = await f.other.setup.change(f.actor,ack.id,{ operation: "configure",expectedRevision: renamed.setupRevision,
      settings: { ...settings,logFunctions: [] } });
    expect(edited.verification).toMatchObject({ requiresReverification: true,activationEligible: false,evidence: null });
    const disabled = await f.other.setup.change(f.actor,ack.id,{ operation: "disable",expectedRevision: edited.setupRevision });
    expect((await f.other.recover(f.actor,disabled,"cleanup")).status).toBe("retirement-scheduled");
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: ack.id,"awsVerification.attempt.state": "verified" })).toBe(1);
  } finally { await f.close(); }
},30_000);

it("rolls back interrupted admission and evidence commit, and retries after exact-reader failure",async () => {
  const f = await install();
  try {
    const original = IamState.prototype.insert;
    const failure = vi.spyOn(IamState.prototype,"insert").mockImplementationOnce(async function(this: IamState,name,value) {
      await original.call(this,name,value);
      throw new PersistenceError("unavailable");
    });
    try { await expect(f.service.setup.change(f.actor,f.ack.id,f.command)).rejects.toThrow(); } finally { failure.mockRestore(); }
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: f.ack.id })).toBe(0);
    expect(f.counts().observations).toBe(0);
    const reader = vi.spyOn(f.service.storage,"reader").mockRejectedValueOnce(new SecretFailure("unavailable"));
    const unavailable = await f.service.setup.change(f.actor,f.ack.id,f.command);
    reader.mockRestore();
    expect(unavailable.verification).toMatchObject({ state: "indeterminate",activationEligible: false,evidence: { finding: "protected_storage" } });
    const realCommit = f.service.lifecycle.recordAwsEligibility.bind(f.service.lifecycle);
    vi.spyOn(f.service.lifecycle,"recordAwsEligibility").mockImplementationOnce(async (...args) => {
      await realCommit(...args);
      throw new PersistenceError("unavailable");
    });
    await expect(f.service.setup.change(f.actor,f.ack.id,{ ...f.command,operationId: "lost-evidence",expectedRevision: unavailable.setupRevision })).rejects.toThrow();
    const stale = await f.other.setup.inspect(f.actor,f.ack.id);
    expect(stale.verification?.activationEligible).toBe(false);
    expect(await f.db.collection("connector_credential_operations").countDocuments({ setupVerification: { $exists: true } })).toBe(0);
    const restored = await f.other.setup.change(f.actor,f.ack.id,{ ...f.command,operationId: "retry",expectedRevision: stale.setupRevision });
    expect(restored.verification?.activationEligible).toBe(true);
  } finally { vi.restoreAllMocks(); await f.close(); }
},30_000);

it("supersedes a worker abandoned after admission using a fresh authorised session and rejects late completion",async () => {
  let entered!: () => void,release!: () => void,first = true;
  const held = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { entered = r; });
  const f = await install(async stage => {
    if (first && stage === "after-assumption") { first = false; entered(); await held; }
  });
  try {
    const initial = f.service.setup.change(f.actor,f.ack.id,f.command);
    await started;
    const later = new Date(clock.now().getTime()+61_000);
    vi.spyOn(clock,"now").mockReturnValue(later);
    try {
      const old = await f.other.setup.inspect(f.second,f.ack.id);
      expect(old.verification).toMatchObject({ state: "stale",activationEligible: false });
      const next = await f.other.setup.change(f.second,f.ack.id,{ ...f.command,operationId: "supersede",expectedRevision: old.setupRevision });
      expect(next.verification?.state).toBe("verified");
    } finally { release(); }
    await expect(initial).rejects.toThrow();
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: f.ack.id,"awsVerification.attempt.state": "stale" })).toBe(1);
  } finally { release(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it.each(["disable","configure","logout","demote","policy","credential","wrong-version"] as const)(
  "rejects stale observations across a second client at %s and never issues a credential",async fault => {
    let intervene: () => Promise<void> = async () => {};
    const f = await install(async stage => {
      if (stage === (fault === "disable" || fault === "logout" || fault === "demote" ? "after-assumption" : "before-commit")) await intervene();
    });
    try {
      const { ack } = f;
      intervene = async () => {
        if (fault === "disable" || fault === "configure") {
          const latest = await f.other.setup.inspect(f.second,ack.id);
          if (fault === "disable") {
            await f.other.setup.change(f.second,ack.id,{ operation: "disable",expectedRevision: latest.setupRevision });
            await f.other.setup.create(f.second,{ ...awsSetupInput,operationId: "replacement" });
          } else await f.other.setup.change(f.second,ack.id,{ operation: "configure",expectedRevision: latest.setupRevision,
            settings: { name: "changed",stackRegion: ack.stackRegion,enabledRegions: ["us-west-2"],logFunctions: [] } });
        } else if (fault === "logout") await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: clock.now().toISOString() } });
        else if (fault === "demote") await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-member" } });
        else if (fault === "policy") await f.db.collection("iam_organisations").updateOne({ id: f.actor.organisationId },{ $inc: { revision: 1 } });
        else if (fault === "credential") await f.db.collection("connector_credentials").updateOne({ "binding.connectorId": ack.id },{ $inc: { revision: 1 } });
        else await f.db.collection("connector_credential_versions").updateOne({ organisationId: f.actor.organisationId },{ $set: { "ref.versionId": "0".repeat(64) } });
      };
      await expect(f.service.setup.change(f.actor,ack.id,f.command)).rejects.toBeInstanceOf(PersistenceError);
      if (fault === "disable" || fault === "logout" || fault === "demote") expect(f.counts().dispatches).toBe(1);
      expect(await f.db.collection("connector_credentials").countDocuments({ activeVersion: { $ne: null } })).toBe(0);
      expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: ack.id,"awsVerification.attempt.state": "verified" })).toBe(0);
    } finally { await f.close(); }
  },30_000);

it("rejects unauthorised admission, deduplicates an in-flight replay and rejects a competing request",async () => {
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { entered = r; });
  const f = await install(async stage => { if (stage === "after-assumption") { entered(); await held; } });
  try {
    for (const actor of [{ ...f.actor,organisationId: "other" },{ ...f.actor,principalId: "stranger" }])
      await expect(f.service.setup.change(actor,f.ack.id,f.command)).rejects.toMatchObject({ code: "not_found" });
    await expect(f.service.setup.change(f.actor,f.ack.id,{ ...f.command,expectedRevision: 1 })).rejects.toMatchObject({ code: "conflict" });
    expect(f.counts().observations).toBe(0);
    const work = f.service.setup.change(f.actor,f.ack.id,f.command);
    await started;
    try {
      const running = await f.other.setup.change(f.actor,f.ack.id,f.command);
      expect(running.verification?.state).toBe("running");
      await expect(f.other.setup.change(f.second,f.ack.id,{ ...f.command,expectedRevision: running.setupRevision,operationId: "two" }))
        .rejects.toMatchObject({ code: "conflict" });
    } finally { release(); }
    expect((await work).verification?.activationEligible).toBe(true);
    expect(f.counts().observations).toBe(1);
  } finally { release(); await f.close(); }
},30_000);
