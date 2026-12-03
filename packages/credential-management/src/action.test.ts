import { randomBytes } from "node:crypto";
import { describe,expect,it,vi } from "vitest";
import { ActionBoundary, type VerifiedAction } from "./action";
import { resubmissionProof, validateMaterial, versionReference, type CredentialBinding } from "./storage";

const binding: CredentialBinding = { organisationId: "org",workspaceId: null,ownerId: null,provider: "github",
  authentication: "github-installation",connectorId: "connector",originId: "installation" };
const ref = versionReference(binding,"create");
const invocationId = "a".repeat(64);
const identity = { organisationId: "org",workspaceId: "ws",principalId: "user",sessionId: "session",credentialRevision: 1,
  receipt: { invocationId,attemptId: invocationId+":a1",ordinal: 1,fence: { executionId: "exec",workerId: "worker",
    leaseId: "lease",simulationGeneration: 1,fencingToken: 1 } } };
const target = { providerResourceId: "repository",capability: "read",region: null };
function fixture(): VerifiedAction {
  return { reference: ref,revision: 1,validUntil: 100,policy: { allowIndependentConnectors: true },grants: [],
    credential: { ...binding,ownerId: null,ownership: { type: "organisation",organisationId: "org" },active: true,
      issuedAt: 0,expiresAt: 100,targets: [target],version: 1 },
    use: { ...target,purpose: "interactive",credentialVersion: 1 } };
}
describe("isolated exact-version action",() => {
  it.each([[-1,1],[0,0],[1,0],[NaN,0],[Infinity,0]])("checks the final local clock at expiry offset %s",async (offset,entries) => {
    let time = 1;
    const dispatch = vi.fn(),row = fixture();
    const action = new ActionBoundary({ current: async (_identity,phase) => {
      if (phase === "issue") time = row.validUntil+offset;
      return row;
    } },{ readExact: async () => ({ authentication: "github-installation",privateKey: randomBytes(16).toString("hex") }) },
    { dispatch },{ now: () => new Date(time) });
    if (entries) await action.execute(identity);
    else await expect(action.execute(identity)).rejects.toThrow("access-denied");
    expect(dispatch).toHaveBeenCalledTimes(entries!);
  });
  it.each([NaN,Infinity,-Infinity])("rejects invalid authority deadline %s",async deadline => {
    const row = fixture(),dispatch = vi.fn();
    row.validUntil = deadline;
    const action = new ActionBoundary({ current: async () => row },{ readExact: vi.fn() },{ dispatch },{ now: () => new Date(1) });
    await expect(action.execute(identity)).rejects.toThrow("access-denied");
    expect(dispatch).not.toHaveBeenCalled();
  });
  it.each(["revoked","expired","background","version","tenant","scope","policy","fence"] as const)("blocks %s at final issue",async reason => {
    const row = fixture(), dispatch = vi.fn(), clock = { now: () => new Date(time) };
    let time = 1;
    const reader = { readExact: vi.fn(async () => {
      if (reason === "revoked") row.credential.active = false;
      if (reason === "expired") time = 100;
      if (reason === "background") row.use.purpose = "background";
      if (reason === "version") row.revision++;
      if (reason === "tenant") row.reference = { ...ref,organisationId: "other" };
      if (reason === "scope") row.use.providerResourceId = "other";
      if (reason === "policy") row.policy.restrictions = { allowedAuthentication: [],allowedProviders: [],allowWrites: false,
        allowBackground: false,maxGrantLifetimeMs: 1,maxPersonalLifetimeMs: 1 };
      return { authentication: "github-installation" as const,privateKey: randomBytes(16).toString("hex") };
    }) };
    const action = new ActionBoundary({ current: async (_,phase) => phase === "issue" && reason === "fence" ? null : row },reader,{ dispatch },clock);
    await expect(action.execute(identity)).rejects.toThrow("access-denied");
    expect(reader.readExact).toHaveBeenCalledWith(ref,"github-installation");
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("captures the admitted identity and withholds the provider result",async () => {
    const original = structuredClone(identity);
    const dispatch = vi.fn(async () => {});
    const action = new ActionBoundary({ current: async captured => {
      expect(captured.principalId).toBe("user"); return fixture();
    } },{ readExact: async () => ({ authentication: "github-installation",privateKey: randomBytes(16).toString("hex") }) },
    { dispatch },{ now: () => new Date(1) });
    const result = action.execute(original); original.principalId = "mutated";
    original.receipt.fence.workerId = "changed-worker";
    original.receipt.invocationId = "f".repeat(64);
    original.credentialRevision++;
    await expect(result).resolves.toBeUndefined(); expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(identity,expect.anything());
  });
});
it("binds keyed resubmission evidence to operation identity and strictly typed material",() => {
  const material = validateMaterial({ authentication: "github-fine-grained-token",token: randomBytes(16).toString("hex") });
  const key = randomBytes(32);
  expect(resubmissionProof(key,ref,material)).not.toBe(resubmissionProof(key,versionReference(binding,"rotate"),material));
  expect(() => validateMaterial({ ...material,permanentAwsKey: true })).toThrow("invalid-request");
  expect(() => validateMaterial({ authentication: "temporary-session",accessKeyId: "AKIA",secretAccessKey: "x" })).toThrow("invalid-request");
});
