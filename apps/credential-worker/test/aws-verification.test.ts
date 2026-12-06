import { describe,expect,it,vi } from "vitest";
import { AwsSetupChange, AwsSetupStatus } from "@agentcontext/contracts";
import { classifyAwsFailure,onboardingProvider } from "../src/aws-verification";
import { verificationSdk } from "../src/aws-verification-sdk";
import { fixedClock,principal,verificationFixture,workloadId } from "./verification-fixture";

const name = "AgentContext-"+"a".repeat(40), external = "c".repeat(64);
const setup = AwsSetupStatus.parse({ id: "one", name: "test", mode: "live", accountId: "123456789013", partition: "aws",
  ownership: { type: "organisation",organisationId: "org" },accessProfile: "lambda-cloudwatch-readonly-v1",profileVersion: 1,regionListVersion: 1,
  provider: "aws",authentication: "managed-role",enabledRegions: ["af-south-1"],stackRegion: "us-east-1",logFunctions: ["checkout"],
  expectedRoleName: name,stackName: name,expectedRolePath: "/agentcontext/",expectedRoleArn: "arn:aws:iam::123456789013:role/agentcontext/"+name,
  templateVersion: "aws-managed-lambda-readonly-v1",configurationRevision: 1,accessRevision: 1,setupRevision: 3,stackRegionLocked: true,
  status: "pending_setup",progress: "awaiting_verification",acknowledgedAt: fixedClock.now().toISOString(),createdBy: "owner",
  createdAt: fixedClock.now().toISOString(),updatedAt: fixedClock.now().toISOString() });
const fixture = () => verificationFixture(setup,external);
describe("protected AWS verification",() => {
  it("pins role, session, regional scope, identity and sampled external-ID controls and projects only observed reads",async () => {
    const f = fixture(), evidence = await f.verify();
    expect(evidence.finding).toBe("verified");
    expect(f.inputs.map(i => i.role)).toEqual(Array(3).fill(setup.expectedRoleArn));
    expect(f.inputs.map(i => i.externalId)).toEqual([external,undefined,"0"+external.slice(1)]);
    expect(new Set(f.inputs.map(i => i.session)).size).toBe(1);
    expect(f.inputs[0]?.policy).toContain("aws:RequestedRegion");
    expect(f.regions).toEqual(["af-south-1"]);
    expect(evidence.identity).toMatchObject({ missingExternalIdDenied: true,incorrectExternalIdDenied: true });
    expect(evidence.regions[0]?.metricsWithData).toEqual([]);
    expect(evidence.regions[0]?.resources[0]?.capabilities).toHaveLength(4);
    for (const secret of [external,"raw-secret","canary-session","canary-access","canary-raw-error"]) expect(JSON.stringify(evidence)).not.toContain(secret);
  });
  it("scopes controlled verification and stops before any detail probe when discovery exceeds approval",async () => {
    const f = fixture(), region = "af-south-1";
    const arn = (name: string) => "arn:aws:lambda:" + region + ":" + setup.accountId + ":function:" + name;
    const allowed = arn("checkout"), excluded = arn("excluded");
    const reserve = vi.fn();
    const scoped = onboardingProvider(f.transport,fixedClock,principal,workloadId,{ installationId: setup.id,account: setup.accountId,
      region,customerRoleArn: setup.expectedRoleArn,customerRoleId: "AROACUSTOMER123456789",
      approvedFunctions: [allowed],excludedFunction: excluded,reserve });
    const config = vi.spyOn(f.transport,"configuration");
    const run = () => scoped.verify(setup,external,"verify",async () => {},new AbortController().signal);
    f.transport.list = vi.fn().mockResolvedValue({ functions: [{ name: "checkout",arn: allowed },{ name: "excluded",arn: excluded }] });
    const result = await run();
    expect(result.finding).toBe("verified");
    expect(result.regions[0]?.resources.map(resource => resource.providerResourceId)).toEqual([allowed]);
    expect(config).toHaveBeenCalledOnce();
    expect(reserve.mock.calls.length).toBeGreaterThan(6);
    expect(f.inputs[0]?.policy).toContain(allowed);
    expect(f.inputs[0]?.policy).not.toContain(excluded);
    config.mockClear();
    f.transport.list = vi.fn().mockResolvedValue({ functions: [{ name: "checkout",arn: allowed },
      { name: "excluded",arn: excluded },{ name: "other",arn: arn("other") }] });
    expect((await run()).finding).toBe("access_denied");
    expect(config).not.toHaveBeenCalled();
  });
  it("rejects caller-selected role, External ID, credentials, region and malformed workload settings",() => {
    for (const field of ["roleArn","externalId","credentials","region"]) expect(AwsSetupChange.safeParse({
      operation: "verify",expectedRevision: 1,operationId: "request",[field]: "arbitrary" }).success).toBe(false);
    expect(() => verificationSdk("relative-profile")).toThrow();
    expect(() => onboardingProvider(fixture().transport,fixedClock,principal,"")).toThrow();
  });
  it.each(["identity","account","session","arn","expiry","negative","ambiguous"] as const)("fails closed for %s",async problem => {
    const f = fixture(), caller = f.transport.caller, assume = f.transport.assume;
    if (problem === "expiry") f.customer.expiration = fixedClock.now();
    f.transport.caller = async (...args) => {
      const c = await caller(...args);
      if (args[0] === f.source && problem === "identity") return { ...c,userId: workloadId+"X:worker" };
      if (args[0] === f.customer && problem === "account") return { ...c,account: "999999999999" };
      if (args[0] === f.customer && problem === "session") return { ...c,arn: c.arn+"/different" };
      return c;
    };
    f.transport.assume = async (keys,input,r,s) => {
      if (problem === "ambiguous") throw Object.assign(new Error(),{ name: "TimeoutError" });
      const result = await assume(keys,problem === "negative" ? { ...input,externalId: external } : input,r,s);
      return problem === "arn" ? { ...result,arn: principal } : result;
    };
    expect((await f.verify()).finding).not.toBe("verified");
    expect(f.regions).toEqual([]);
  });
  it("reports empty, incomplete and mismatched discovery without guessing coverage",async () => {
    const f = fixture(), config = vi.spyOn(f.transport,"configuration");
    f.transport.list = async () => ({ functions: [] });
    expect((await f.verify()).regions[0]?.probes).toContainEqual({ capability: "lambda:configuration",finding: "resource_absent" });
    expect(config).not.toHaveBeenCalled();
    let pages = 0;
    f.transport.list = async () => ({ functions: [],next: String(++pages) });
    expect((await f.verify()).finding).toBe("incomplete");
    expect(pages).toBe(2);
    f.transport.list = async () => ({ functions: [{ name: "checkout",arn: "arn:aws:lambda:us-east-1:999999999999:function:checkout" }] });
    expect((await f.verify()).regions[0]).toMatchObject({ resources: [],discovery: "unavailable" });
    expect(config).not.toHaveBeenCalled();
  });
  it("binds each retry to current authority and aborts before further dispatch",async () => {
    const f = fixture(), guard = vi.fn(async () => {}), failure = Object.assign(new Error("canary"),{ name: "ThrottlingException" });
    f.transport.metric = vi.fn(async () => { throw failure; });
    expect((await f.verify(guard)).finding).toBe("throttled");
    expect(f.transport.metric).toHaveBeenCalledTimes(2);
    f.transport.metric = vi.fn(async () => { guard.mockRejectedValue(new Error("revoked")); throw failure; });
    await expect(f.verify(guard)).rejects.toThrow("revoked");
    expect(f.transport.metric).toHaveBeenCalledTimes(1);
    const cancelled = fixture();
    expect((await cancelled.verify(undefined,AbortSignal.abort())).finding).toBe("cancelled");
    expect((await cancelled.verify(undefined,AbortSignal.abort(new DOMException("deadline","TimeoutError")))).finding).toBe("timeout");
    expect(cancelled.inputs).toHaveLength(0);
  });
  it.each(["workload","authority","assume","negative-control","inventory","configuration","retry"] as const)(
    "stops waiting for %s and ignores late success or rejection",async stage => {
      const f = fixture(), controller = new AbortController();
      let entered!: () => void, release!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const wait = async () => { entered(); await held; };
      const guard = vi.fn(stage === "authority" ? wait : async () => {});
      const assume = f.transport.assume, list = f.transport.list;
      if (stage === "workload") f.transport.workload = async () => { await wait(); return f.source; };
      if (stage === "assume" || stage === "negative-control") f.transport.assume = async (...args) => {
        if (stage === "assume" || args[1].externalId === undefined) await wait();
        return assume(...args);
      };
      if (stage === "inventory") f.transport.list = async (...args) => { await wait(); return list(...args); };
      if (stage === "configuration") f.transport.configuration = async () => { await wait(); throw Error("private-late-error"); };
      if (stage === "retry") f.transport.metric = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error(),{ name: "ThrottlingException" }))
        .mockImplementationOnce(async () => { await wait(); return 0; });
      const dispatch = (["caller","assume","list","configuration","metric","logs"] as const).map(method => vi.spyOn(f.transport,method));
      const result = f.verify(guard,controller.signal);
      await reached;
      const cancelled = stage === "negative-control" || stage === "configuration";
      controller.abort(new DOMException("private-reason",cancelled ? "AbortError" : "TimeoutError"));
      const evidence = await result;
      expect(evidence.finding).toBe(cancelled ? "cancelled" : "timeout");
      expect(JSON.stringify(evidence)).not.toContain("private-");
      const counts = dispatch.map(spy => spy.mock.calls.length);
      release();
      await new Promise(resolve => setImmediate(resolve));
      expect(dispatch.map(spy => spy.mock.calls.length)).toEqual(counts);
      if (stage === "retry") expect(f.transport.metric).toHaveBeenCalledTimes(2);
    });

  it("checks temporary credential expiry before issuing the next request",async () => {
    const f = fixture(), logs = vi.spyOn(f.transport,"logs");
    f.transport.metric = async () => { f.customer.expiration = fixedClock.now(); return 0; };
    expect((await f.verify()).finding).toBe("expired");
    expect(logs).not.toHaveBeenCalled();
  });

  it.each([["ResourceNotFoundException","resource_absent"],["OptInRequired","region_not_enabled"],["RegionDisabled","region_unavailable"],
    ["ExpiredToken","expired"],["AccessDeniedException","access_denied"],["ServiceException","temporary_failure"],["Unrecognized","indeterminate"]])(
    "normalizes %s", (name,finding) => expect(classifyAwsFailure(Object.assign(new Error("sensitive"),{ name }))).toBe(finding));
});
