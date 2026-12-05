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
  let entered!: () => void,release!: () => void,first = true,newAttemptId: string | undefined;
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
      newAttemptId = next.verification?.id;
    } finally { release(); }
    await expect(initial).rejects.toThrow();
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: f.ack.id,"awsVerification.attempt.state": "stale" })).toBe(1);
    expect(newAttemptId).toBeTypeOf("string");
    expect(await f.other.setup.resolveEligibility(f.second,f.ack.id)).toMatchObject({ attemptId: newAttemptId });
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


it.each(["reader-open","exact-read","terminal-write","terminal-deadline","secret-deadline"] as const)("cancels a stalled %s before release and prevents late eligibility",async stage => {
  const f = await install(), controller = new AbortController();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const deadline = stage.endsWith("-deadline");
  let expire: (() => void) | undefined;
  const close = vi.fn(), read = vi.fn(async () => { entered(); await held; throw new Error("private-late-read"); });
  try {
    if (deadline) {
      // Preserve the driver's real timers. Fire only the coordinator's original sixty-second timer.
      const realTimer = globalThis.setTimeout;
      vi.spyOn(globalThis,"setTimeout").mockImplementation(new Proxy(realTimer,{
        apply(target,receiver,args) {
          if (args[1] === 60_000 && !expire) expire = args[0] as () => void;
          return Reflect.apply(target,receiver,args);
        }
      }));
    }
    if (stage === "terminal-write" || stage === "terminal-deadline") {
      const record = f.service.lifecycle.recordAwsEligibility.bind(f.service.lifecycle);
      vi.spyOn(f.service.lifecycle,"recordAwsEligibility").mockImplementationOnce(async (...args) => {
        await record(...args);
        entered();
        await held;
      });
    } else {
      vi.spyOn(f.service.storage,"reader").mockImplementationOnce(async () => {
        if (stage === "reader-open") { entered(); await held; }
        return { readExact: read,close };
      });
    }
    const request = f.service.setup.change(f.actor,f.ack.id,f.command,controller.signal);
    await Promise.race([started,request.then(() => { throw Error("Expected verification to stall"); })]);
    if (deadline) { expect(expire).toBeTypeOf("function"); expire!(); }
    else controller.abort(new Error("private-cancellation"));
    await expect(request).rejects.toMatchObject({ code: deadline ? "timeout" : "conflict" });
    if (stage === "exact-read") expect(close).toHaveBeenCalledOnce();
    const observations = f.counts();
    release();
    await new Promise(resolve => setImmediate(resolve));
    if (stage === "reader-open") { expect(close).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled(); }
    expect(f.counts()).toEqual(observations);
    expect(await f.other.setup.resolveEligibility(f.second,f.ack.id)).toBeNull();
    const receipt = await f.db.collection("iam_receipts").findOne({ resourceId: f.ack.id });
    expect(receipt?.awsVerification.attempt).toMatchObject({ state: "stale",evidence: { finding: deadline ? "timeout" : "cancelled" } });
    expect(await f.db.collection("connector_credential_operations").countDocuments({ setupVerification: { $exists: true } })).toBe(0);
    const status = await f.other.setup.inspect(f.second,f.ack.id);
    expect((await f.other.setup.change(f.second,f.ack.id,{ ...f.command,operationId: "retry-cancelled",expectedRevision: status.setupRevision }))
      .verification?.activationEligible).toBe(true);
  } finally { release(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it("discards a terminal commit acknowledgement received after the coordinator stopped waiting",async () => {
  const f = await install(), controller = new AbortController();
  let release!: () => void, entered!: () => void, terminal = false;
  const held = new Promise<void>(resolve => { release = resolve; }), committed = new Promise<void>(resolve => { entered = resolve; });
  try {
    const record = f.service.lifecycle.recordAwsEligibility.bind(f.service.lifecycle);
    vi.spyOn(f.service.lifecycle,"recordAwsEligibility").mockImplementationOnce(async (...args) => {
      await record(...args);
      terminal = true;
    });
    const confirm = vi.spyOn(f.service.lifecycle,"confirmAwsEligibility");
    const transaction = f.runtime.transaction.bind(f.runtime);
    vi.spyOn(f.runtime,"transaction").mockImplementation(new Proxy(transaction,{
      apply(target,receiver,args) {
        const pending: Promise<unknown> = Reflect.apply(target,receiver,args);
        return pending.then(async value => {
          if (terminal) { terminal = false; entered(); await held; }
          return value;
        });
      }
    }));
    const request = f.service.setup.change(f.actor,f.ack.id,f.command,controller.signal);
    await Promise.race([committed,request.then(() => { throw Error("Expected a held acknowledgement"); })]);
    expect(await f.other.setup.resolveEligibility(f.second,f.ack.id)).toBeNull();
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "conflict" });
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(confirm).not.toHaveBeenCalled();
    expect((await f.other.setup.inspect(f.second,f.ack.id)).verification).toMatchObject({ activationEligible: false,evidence: null });
  } finally { release(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it("cannot publish an unacknowledged terminal transaction after cancellation",async () => {
  const f = await install(), controller = new AbortController();
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const confirm = f.service.lifecycle.confirmAwsEligibility.bind(f.service.lifecycle);
    vi.spyOn(f.service.lifecycle,"confirmAwsEligibility").mockImplementationOnce(async (...args) => {
      entered();
      await held;
      return confirm(...args);
    });
    const request = f.service.setup.change(f.actor,f.ack.id,f.command,controller.signal);
    await Promise.race([started,request.then(() => { throw Error("Expected verification to stall"); })]);
    const filter = { organisationId: f.actor.organisationId };
    const row = await f.db.collection("connector_credential_operations").findOne(filter);
    expect(row?.setupVerification).toBeDefined();
    expect(row?.setupVerification.acknowledgedAt).toBeUndefined();
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: "conflict" });
    release();
    expect(await f.other.setup.resolveEligibility(f.second,f.ack.id)).toBeNull();
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: f.ack.id,"awsVerification.attempt.state": "verified" })).toBe(1);
  } finally { release(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it.each(["settlement-late","acknowledgement-lost"] as const)(
  "recovers a dispatched confirmation after %s without the original coordinator",async mode => {
    const f = await install();
    let confirmationBody = false,intercepted = false,expire: (() => void) | undefined;
    let enterCommit!: () => void,releaseCommit!: () => void,applyCommit!: () => void;
    const commitEntered = new Promise<void>(resolve => { enterCommit = resolve; });
    const held = new Promise<void>(resolve => { releaseCommit = resolve; });
    const commitApplied = new Promise<void>(resolve => { applyCommit = resolve; });
    try {
      const realTimer = globalThis.setTimeout;
      vi.spyOn(globalThis,"setTimeout").mockImplementation(new Proxy(realTimer,{
        apply(target,receiver,args) {
          if (args[1] === 60_000 && !expire) expire = args[0] as () => void;
          return Reflect.apply(target,receiver,args);
        }
      }));
      const confirm = f.service.lifecycle.confirmAwsEligibility.bind(f.service.lifecycle);
      vi.spyOn(f.service.lifecycle,"confirmAwsEligibility").mockImplementationOnce(async (...args) => {
        await confirm(...args);
        confirmationBody = true;
      });
      const client = f.runtime.db.client, startSession = client.startSession.bind(client);
      vi.spyOn(client,"startSession").mockImplementation(new Proxy(startSession,{
        apply(target,receiver,args) {
          const session = Reflect.apply(target,receiver,args), commit = session.commitTransaction.bind(session);
          vi.spyOn(session,"commitTransaction").mockImplementation(new Proxy(commit,{
            async apply(targetCommit,commitReceiver,commitArgs) {
              if (confirmationBody && !intercepted) {
                intercepted = true;
                confirmationBody = false;
                enterCommit();
                if (mode === "settlement-late") await held;
                const result = await Reflect.apply(targetCommit,commitReceiver,commitArgs);
                applyCommit();
                if (mode === "acknowledgement-lost") await held;
                return result;
              }
              return Reflect.apply(targetCommit,commitReceiver,commitArgs);
            }
          }));
          return session;
        }
      }));
      let cleanupUnavailable = 0;
      const transaction = f.runtime.transaction.bind(f.runtime);
      vi.spyOn(f.runtime,"transaction").mockImplementation(new Proxy(transaction,{
        apply(target,receiver,args) {
          if (args[0] === "aws-verification-interrupted") {
            cleanupUnavailable++;
            return Promise.reject(new PersistenceError("unavailable"));
          }
          return Reflect.apply(target,receiver,args);
        }
      }));

      const request = f.service.setup.change(f.actor,f.ack.id,f.command);
      await Promise.race([commitEntered,request.then(() => { throw Error("Expected confirmation settlement to stall"); })]);
      if (mode === "acknowledgement-lost") await commitApplied;
      expect(expire).toBeTypeOf("function");
      expire!();
      await expect(request).rejects.toMatchObject({ code: "unknown_outcome" });
      expect(cleanupUnavailable).toBe(0);

      releaseCommit();
      await commitApplied;
      await new Promise(resolve => setImmediate(resolve));
      await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },
        { $set: { revokedAt: clock.now().toISOString() } });

      const freshRuntime = await openChild(f.db.databaseName);
      try {
        const fresh = await awsSetupService(freshRuntime,undefined,undefined,undefined,{
          workloadRoleId: workloadId,verify: async () => { throw Error("Recovery must not dispatch provider verification"); }
        });
        let unavailable = true;
        const freshTransaction = freshRuntime.transaction.bind(freshRuntime);
        vi.spyOn(freshRuntime,"transaction").mockImplementation(new Proxy(freshTransaction,{
          apply(target,receiver,args) {
            if (unavailable && args[0] === "aws-setup") {
              unavailable = false;
              return Promise.reject(new PersistenceError("unavailable"));
            }
            return Reflect.apply(target,receiver,args);
          }
        }));
        await expect(fresh.setup.resolveEligibility(f.second,f.ack.id)).rejects.toMatchObject({ code: "unavailable" });
        const resolved = await fresh.setup.resolveEligibility(f.second,f.ack.id);
        expect(resolved).toMatchObject({ attemptId: expect.any(String),credentialVersion: expect.any(String) });
        expect(await fresh.setup.resolveEligibility(f.second,f.ack.id)).toEqual(resolved);
        expect(f.counts().observations).toBe(1);
        const operation = await f.db.collection("connector_credential_operations").findOne({
          organisationId: f.actor.organisationId,"command.connectorId": f.ack.id
        });
        expect(operation?.setupVerification).toMatchObject({
          acknowledgedAt: expect.any(Number),confirmationAdmittedAt: expect.any(Number),observationProof: expect.any(String)
        });
        expect(operation!.setupVerification!.confirmationAdmittedAt)
          .toBeGreaterThanOrEqual(operation!.setupVerification!.acknowledgedAt!);
        expect(operation!.setupVerification!.confirmationAdmittedAt)
          .toBeLessThan(Date.parse((await f.other.setup.inspect(f.second,f.ack.id)).verification!.deadline));
      } finally { await freshRuntime.close(); }
    } finally { releaseCommit(); vi.restoreAllMocks(); await f.close(); }
  },30_000);

it.each(["disable","configuration","access-revision","credential-revocation","authority-revision","superseding-attempt"] as const)(
  "does not let a pending confirmation override %s",async race => {
    const f = await install();
    let release!: () => void,enter!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }),entered = new Promise<void>(resolve => { enter = resolve; });
    try {
      const confirm = f.service.lifecycle.confirmAwsEligibility.bind(f.service.lifecycle);
      vi.spyOn(f.service.lifecycle,"confirmAwsEligibility").mockImplementationOnce(async (...args) => {
        enter();
        await held;
        return confirm(...args);
      });
      const request = f.service.setup.change(f.actor,f.ack.id,f.command);
      await Promise.race([entered,request.then(() => { throw Error("Expected confirmation body to stall"); })]);
      const originalReceipt = await f.db.collection("iam_receipts").findOne({ resourceId: f.ack.id });
      const originalAttemptId = originalReceipt?.awsVerification?.attempt.id;
      if (race === "disable" || race === "configuration") {
        const current = await f.db.collection("aws_connector_setups").findOne({ organisationId: f.actor.organisationId,id: f.ack.id });
        const expectedRevision = current!.data.setupRevision;
        const operation = race === "disable"
          ? f.other.setup.change(f.second,f.ack.id,{ operation: "disable",expectedRevision })
          : f.other.setup.change(f.second,f.ack.id,{ operation: "configure",expectedRevision,
            settings: { name: "changed",stackRegion: f.ack.stackRegion,enabledRegions: ["us-west-2"],logFunctions: [] } });
        await expect(operation).rejects.toMatchObject({ code: "write_conflict" });
      } else if (race === "access-revision") {
        await f.db.collection("aws_connector_setups").updateOne({ organisationId: f.actor.organisationId,id: f.ack.id },
          { $inc: { "data.accessRevision": 1 } });
      } else if (race === "credential-revocation") {
        await f.db.collection("connector_credentials").updateOne({ "binding.connectorId": f.ack.id },
          { $inc: { revision: 1 },$set: { revokedAt: clock.now().getTime(),cleanup: "due" } });
      } else if (race === "superseding-attempt") {
        const current = await f.db.collection("aws_connector_setups").findOne({ organisationId: f.actor.organisationId,id: f.ack.id });
        await expect(f.other.setup.change(f.second,f.ack.id,{ ...f.command,operationId: "supersede-confirmation",
          expectedRevision: current!.data.setupRevision })).rejects.toMatchObject({ code: "write_conflict" });
      }

      release();
      await Promise.allSettled([request]);
      if (race === "disable" || race === "configuration") {
        const current = await f.other.setup.inspect(f.second,f.ack.id);
        if (race === "disable") await f.other.setup.change(f.second,f.ack.id,{ operation: "disable",expectedRevision: current.setupRevision });
        else await f.other.setup.change(f.second,f.ack.id,{ operation: "configure",expectedRevision: current.setupRevision,
          settings: { name: "changed",stackRegion: current.stackRegion,enabledRegions: ["us-west-2"],logFunctions: [] } });
      } else if (race === "authority-revision") {
        await f.db.collection("iam_organisations").updateOne({ id: f.actor.organisationId },{ $inc: { revision: 1 } });
      } else if (race === "superseding-attempt") {
        const current = await f.other.setup.inspect(f.second,f.ack.id);
        const next = await f.other.setup.change(f.second,f.ack.id,{ ...f.command,operationId: "supersede-confirmation",
          expectedRevision: current.setupRevision });
        expect(next.verification?.state).toBe("verified");
      }

      const eligibility = await f.other.setup.resolveEligibility(f.second,f.ack.id);
      if (race === "superseding-attempt") {
        expect(eligibility?.attemptId).toBeTypeOf("string");
        expect(eligibility?.attemptId).not.toBe(originalAttemptId);
        expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: f.ack.id })).toBe(2);
      } else expect(eligibility).toBeNull();
      expect(f.counts().observations).toBe(race === "superseding-attempt" ? 2 : 1);
    } finally { release(); vi.restoreAllMocks(); await f.close(); }
  },30_000);

it.each(["missing","attempt","configuration","access","version","store","revoked","origin","principal","workload-role-id","authority",
  "extra-target","missing-target","duplicate","region","arn","logs","failed","stale","proof","customer","negative-control",
  "scope","credential-command","creator","role","expired-at-completion","unacknowledged","late-ack","customer-role-id"] as const)(
  "withholds current eligibility for inconsistent %s while retaining the durable evidence",async fault => {
    const f = await install();
    try {
      const id = f.ack.id;
      expect((await f.service.setup.change(f.actor,id,f.command)).verification?.activationEligible).toBe(true);
      const operations = f.db.collection("connector_credential_operations"), receipts = f.db.collection("iam_receipts");
      const receipt = await receipts.findOne({ resourceId: id }), op = await operations.findOne({ organisationId: f.actor.organisationId });
      if (!receipt || !op) throw new Error("missing test records");
      const targets = op.setupVerification.targets as { providerResourceId: string; region: string; capability: string }[];
      const first = targets[0]!;
      const setOperation = (key: string,value: unknown) => operations.updateOne({ _id: op._id },{ $set: { [key]: value } });
      const setAttempt = (key: string,value: unknown) => receipts.updateOne({ _id: receipt._id },{ $set: { ["awsVerification."+key]: value } });
      switch (fault) {
        case "unacknowledged": await operations.updateOne({ _id: op._id },{ $unset: { "setupVerification.acknowledgedAt": "" } }); break;
        case "late-ack": await setOperation("setupVerification.acknowledgedAt",Date.parse(receipt.awsVerification.attempt.deadline)); break;
        case "missing": await operations.updateOne({ _id: op._id },{ $unset: { setupVerification: "" } }); break;
        case "attempt": await setOperation("setupVerification.attemptId","other"); break;
        case "configuration": await setOperation("setupVerification.configurationRevision",99); break;
        case "access": await setOperation("setupVerification.accessRevision",99); break;
        case "version": await setAttempt("attempt.credentialVersion","f".repeat(64)); break;
        case "store": await setAttempt("ref.store",op.ref.store === "mongodb" ? "secrets-manager" : "mongodb"); break;
        case "revoked": await f.db.collection("connector_credentials").updateOne({ credentialId: op.credentialId },{ $set: { revokedAt: 1 } }); break;
        case "origin": await setAttempt("originId","other-installation"); break;
        case "principal": await setAttempt("trustedPrincipal",principal+"Elsewhere"); break;
        case "workload-role-id": await setAttempt("workloadRoleId",workloadId+"X"); break;
        case "authority": await f.db.collection("iam_organisations").updateOne({ id: f.actor.organisationId },{ $inc: { revision: 1 } }); break;
        case "extra-target": await setOperation("setupVerification.targets",[...targets,{ ...first,providerResourceId: first.providerResourceId+"-other" }]); break;
        case "missing-target": await setOperation("setupVerification.targets",targets.slice(1)); break;
        case "duplicate": await setOperation("setupVerification.targets",[targets[1],...targets.slice(1)]); break;
        case "region": await setOperation("setupVerification.targets.0.region","us-west-2"); break;
        case "arn": await setOperation("setupVerification.targets.0.providerResourceId",first.providerResourceId+"-other"); break;
        case "logs": await setOperation("setupVerification.targets.0",{ ...first,providerResourceId: first.providerResourceId+"-other",capability: "cloudwatch:logs" }); break;
        case "failed": case "stale": await setAttempt("attempt.state",fault); break;
        case "proof": await setOperation("proof","f".repeat(64)); break;
        case "customer-role-id": await setAttempt("attempt.evidence.identity.roleId",workloadId); break;
        case "customer": await setAttempt("attempt.evidence.identity.accountId","999999999999"); break;
        case "negative-control": await setAttempt("attempt.evidence.identity.incorrectExternalIdDenied",false); break;
        case "scope": await setAttempt("attempt.evidence.regions.0.resources.0.inventoryRevision",99); break;
        case "credential-command": await setOperation("command.expectedRevision",1); break;
        case "creator": await setOperation("original.sessionId","different-session"); break;
        case "role": await setAttempt("expectedRoleArn",principal); break;
        case "expired-at-completion": await setAttempt("attempt.evidence.identity.expiresAt",receipt.awsVerification.attempt.completedAt); break;
      }
      const before = await receipts.findOne({ _id: receipt._id });
      const invalidRecord = (error: unknown) => {
        if (!(error instanceof PersistenceError) || error.code !== "invalid_record") throw error;
        return null;
      };
      expect(await f.other.setup.resolveEligibility(f.second,id).catch(invalidRecord)).toBeNull();
      const status = await f.other.setup.inspect(f.second,id).catch(invalidRecord);
      if (status) expect(status.verification).toMatchObject({ activationEligible: false,requiresReverification: true,evidence: null });
      expect(await receipts.findOne({ _id: receipt._id })).toEqual(before);
    } finally { await f.close(); }
  },30_000);

it.each(["configure","disable"] as const)("serializes eligibility behind concurrent %s",async operation => {
  const f = await install();
  let held!: () => void, entered!: () => void, release!: () => void;
  const writerLocked = new Promise<void>(resolve => { held = resolve; });
  const readerEntered = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  try {
    const id = f.ack.id, status = await f.service.setup.change(f.actor,id,f.command);
    const original = IamState.prototype.fence;
    let calls = 0;
    vi.spyOn(IamState.prototype,"fence").mockImplementation(async function(this: IamState,...args) {
      const index = ++calls;
      if (index === 2) entered();
      await original.apply(this,args);
      if (index === 1) { held(); await resume; }
    });
    const write = operation === "disable"
      ? f.service.setup.change(f.actor,id,{ operation,expectedRevision: status.setupRevision })
      : f.service.setup.change(f.actor,id,{ operation,expectedRevision: status.setupRevision,settings: {
        name: status.name,stackRegion: status.stackRegion,enabledRegions: ["us-west-2"],logFunctions: [] } });
    await writerLocked;
    const read = f.other.setup.resolveEligibility(f.second,id);
    await readerEntered;
    release();
    const [,eligibility] = await Promise.all([write,read]);
    expect(eligibility).toBeNull();
    expect(await f.db.collection("iam_receipts").countDocuments({ resourceId: id,"awsVerification.attempt.state": "verified" })).toBe(1);
  } finally { release(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it("resolves exact unordered targets after STS expiry without issuing credentials",async () => {
  const f = await install();
  try {
    const id = f.ack.id;
    const status = await f.service.setup.change(f.actor,id,f.command);
    const before = await f.service.setup.resolveEligibility(f.actor,id);
    expect(before?.targets.length).toBe(8);
    const ops = f.db.collection("connector_credential_operations"), op = await ops.findOne({ organisationId: f.actor.organisationId });
    if (!op) throw new Error("missing operation");
    await ops.updateOne({ _id: op._id },{ $set: { "setupVerification.targets": [...op.setupVerification.targets].reverse() } });
    vi.spyOn(clock,"now").mockReturnValue(new Date(Date.parse(status.verification!.evidence!.identity!.expiresAt)+1));
    expect(await f.other.setup.resolveEligibility(f.second,id)).toEqual(before);
    expect(f.counts()).toEqual({ observations: 1,dispatches: 3 });
  } finally { vi.restoreAllMocks(); await f.close(); }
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
