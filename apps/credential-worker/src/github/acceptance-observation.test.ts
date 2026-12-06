import { generateKeyPairSync,sign } from "node:crypto";
import { canonicalJson,connectorAuthorityEvidence } from "@agentcontext/domain";
import { expect,it,vi } from "vitest";
import { retainGitHubObservations,verifyGitHubObservation,type OriginalGitHubObservation } from "./acceptance-observation";
import { offlineGitHubPlan,type GitHubDeploymentPlan } from "./acceptance-plan";
import { GitHubFailure } from "./transport";

const { publicKey,privateKey } = generateKeyPairSync("ed25519");
const initial = Date.parse("2027-01-01T00:00:00Z"), deadline = initial+15_000;
const plan: GitHubDeploymentPlan = {
  version:2,candidate:"a".repeat(40),baseline:"b".repeat(40),campaign:"fixture",deployment:"fixture",
  provider:"mongodb",deploymentManifestDigest:"1".repeat(64),maxRequests:3,deadline:new Date(deadline).toISOString(),
  scope:{ organisationId:"fixture",accountId:40,repositoryIds:[60],excludedRepositoryId:61,installationId:30,patUserId:50,
    agentWorkspaceId:"agents",knowledgeWorkspaceId:"knowledge",appId:20,appKeyFingerprint:"2".repeat(64),executionStrategy:"scripted-repository-investigator" },
  allocations:[{ phase:"upstream-observation",runId:"observe",maxRequests:3 }]
};
const clock = { now: () => new Date(initial) };
const original: OriginalGitHubObservation = {
  connectorId:"repository",workspaceId:"agents",repositoryId:60,accountId:40,baselineAttemptId:"original-attempt",
  materialDigest:"3".repeat(64),identityId:30,authentication:"github-installation",partition:"metadata",observedAt:initial-3000,expiresAt:initial+9000
};
function authorize(scope = original,mechanism = "installation-token-revoked",maxAttempts = 1,providerExpiresAt?: number) {
  const deploymentDigest = plan.deploymentManifestDigest;
  const approval = { approvalId:"fixture-observation",digest:offlineGitHubPlan(plan).digest,
    phase:"upstream-observation",runId:"observe",deadline:plan.deadline,category:"upstream-observation" };
  const grant = { version:1,campaign:plan.campaign,deploymentDigest,approvalId:approval.approvalId,runId:approval.runId,
    mechanism,operatorActionReference:"synthetic-operator-action",original:scope,deadline,maxAttempts,
    ...(providerExpiresAt !== undefined && { providerExpiresAt }) };
  const detached = (domain: string,values: unknown[]) =>
    sign(null,Buffer.from(JSON.stringify([domain,...values])),privateKey).toString("base64url");
  return { plan,deploymentDigest,clock,verifier:publicKey,
    approval:{ ...approval,signature:detached("agentcontext-github-acceptance-v2",Object.values(approval)) },
    observation:{ ...grant,signature:sign(null,Buffer.from(canonicalJson(["agentcontext-github-upstream-observation-v1",grant])),
      privateKey).toString("base64url") } };
}

it("requires the operator signature and original approved identity, phase, and physical budget",() => {
  const input = authorize();
  expect(verifyGitHubObservation(input)).toMatchObject({ mechanism:"installation-token-revoked",original });
  expect(() => verifyGitHubObservation({ ...input,observation:{ ...input.observation,operatorActionReference:"changed" } })).toThrow();
  expect(() => verifyGitHubObservation({ ...input,deploymentDigest:"0".repeat(64) })).toThrow();
  expect(() => verifyGitHubObservation(authorize({ ...original,repositoryId:61 }))).toThrow();
  expect(() => verifyGitHubObservation(authorize({ ...original,identityId:31 }))).toThrow();
  expect(() => verifyGitHubObservation(authorize(original,"pat-revoked"))).toThrow();
  expect(() => verifyGitHubObservation(authorize(original,"installation-token-revoked",3))).toThrow();
  expect(() => verifyGitHubObservation({ ...input,clock:{ now:() => new Date(deadline) } })).toThrow();
  for (const field of ["campaign","approvalId","runId","mechanism"] as const) {
    expect(() => verifyGitHubObservation({ ...input,observation:{ ...input.observation,[field]:"wrong" } })).toThrow();
  }
});

it("uses only the exact retained original and preserves rejection semantics and request counts",async () => {
  const report = vi.fn(), scoped = retainGitHubObservations(clock,deadline,report);
  scoped.remember({ original,current:async () => {},token:async () => "synthetic-original" });
  const send = vi.fn(async (url: URL, request: RequestInit) => {
    expect(url.pathname).toBe("/repositories/60");
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer synthetic-original");
    return new Response(null,{ status:404 });
  });
  const authority = { send,current:() => {},reserve:vi.fn() };
  await expect(scoped.observe(verifyGitHubObservation(authorize({ ...original,materialDigest:"4".repeat(64) })),authority)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  const approved = verifyGitHubObservation(authorize());
  await expect(scoped.observe(approved,authority)).resolves.toEqual({ outcome:"repository-inaccessible",dispatched:1 });
  await expect(scoped.observe(approved,authority)).rejects.toThrow();
  expect(report).toHaveBeenCalledExactlyOnceWith(original);
  expect(authority.reserve).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it("withholds physical requests if the original local grant or protected material is unavailable",async () => {
  const authority = { send:vi.fn(),current:() => {},reserve:vi.fn() };
  const capture = retainGitHubObservations(clock,deadline,() => {});
  const entry = { original,current:async () => {},token:async () => { throw new Error("fixture unavailable"); } };
  const approved = verifyGitHubObservation(authorize());
  capture.remember({ ...entry,current:async () => { throw new Error("fixture revoked"); } });
  await expect(capture.observe(approved,authority)).resolves.toEqual({ outcome:"local-authority-denied",dispatched:0 });
  capture.remember(entry);
  await expect(capture.observe(approved,authority)).resolves.toEqual({ outcome:"selected-provider-unavailable",dispatched:0 });
  expect(authority.send).not.toHaveBeenCalled();
  expect(authority.reserve).not.toHaveBeenCalled();
});

it("observes expiry only with the expressly authorized original and preserves a successful response",async () => {
  const expired = { ...original,expiresAt:initial-1 };
  const capture = retainGitHubObservations(clock,deadline,() => {});
  const entry = { original:expired,current:async () => {},token:vi.fn(async () => "synthetic-original") };
  const authority = { send:vi.fn(async () => new Response(null,{ status:401 })),current:() => {},reserve:vi.fn() };
  capture.remember(entry);
  await expect(capture.observe(verifyGitHubObservation(authorize(expired)),authority)).rejects.toThrow();
  expect(authority.send).not.toHaveBeenCalled();
  const diagnostic = verifyGitHubObservation(authorize(expired,"installation-token-expired"));
  await expect(capture.observe(diagnostic,authority)).resolves.toEqual({ outcome:"expired-credential",dispatched:1 });
  capture.remember(entry);
  authority.send.mockResolvedValueOnce(Response.json({ id:60,name:"fixture",owner:{ id:40,login:"team" },
    private:true,visibility:"private",default_branch:"main",archived:false }));
  await expect(capture.observe(diagnostic,authority)).resolves.toEqual({ outcome:"accepted",dispatched:1 });
  expect(entry.token).toHaveBeenCalledTimes(2);
  expect(authority.reserve).toHaveBeenCalledTimes(2);
});

it("uses the approved upstream PAT expiry while the ordinary local PAT authority is still current",async () => {
  const pat = { ...original,authentication:"github-fine-grained-token" as const,identityId:50 };
  const target = { providerResourceId:"60",capability:"read",region:null };
  const authority = { connectorId:pat.connectorId,ownership:{ type:"workspace" as const,organisationId:"fixture",workspaceId:"agents" },
    provider:"github" as const,authentication:pat.authentication,ownerId:"owner",version:1,active:true,
    issuedAt:pat.observedAt,expiresAt:pat.expiresAt,targets:[target] };
  let now = initial-1;
  const movingClock = { now:()=>new Date(now) };
  const capture = retainGitHubObservations(movingClock,deadline,()=>{});
  const current = async () => {
    if (!connectorAuthorityEvidence(authority,{ allowIndependentConnectors:true },"agents","owner",
      { ...target,credentialVersion:1,purpose:"interactive" },[],now)) throw new Error("local authority expired");
  };
  const token = vi.fn(async () => "synthetic-original");
  const send = vi.fn(async () => new Response(null,{ status:401 }));
  const args = { send,current:()=>{},reserve:vi.fn() };
  const entry = { original:pat,current,token };
  capture.remember(entry);
  expect(() => verifyGitHubObservation(authorize(pat,"pat-expired"))).toThrow();
  expect(() => verifyGitHubObservation(authorize(pat,"pat-expired",1,pat.expiresAt))).toThrow();
  const approved = verifyGitHubObservation(authorize(pat,"pat-expired",1,initial));
  await expect(capture.observe(approved,args)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  now = initial;
  await expect(capture.observe(approved,args)).resolves.toEqual({ outcome:"expired-credential",dispatched:1 });
  capture.remember(entry);
  now = pat.expiresAt;
  await expect(capture.observe(approved,args)).resolves.toEqual({ outcome:"local-authority-denied",dispatched:0 });
  expect(token).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  now = initial;
  let checks = 0;
  capture.remember({ ...entry,current:async () => {
    await current();
    if (++checks === 2) now = pat.expiresAt;
  } });
  await expect(capture.observe(approved,args)).resolves.toEqual({ outcome:"local-authority-denied",dispatched:0 });
  expect(send).toHaveBeenCalledTimes(1);

  now = initial;
  capture.remember({ ...entry,token:async () => {
    now = pat.expiresAt;
    throw new GitHubFailure("authority-denied");
  } });
  await expect(capture.observe(approved,args)).resolves.toEqual({ outcome:"local-authority-denied",dispatched:0 });
  expect(send).toHaveBeenCalledTimes(1);
});

it("requires a Contents request before reporting the retained Contents partition as accepted",async () => {
  const contents = { ...original,partition:"contents" as const };
  expect(() => verifyGitHubObservation(authorize(contents))).toThrow();
  expect(() => verifyGitHubObservation(authorize(contents,"installation-token-revoked",2))).toThrow();
  const approved = verifyGitHubObservation(authorize(contents,"installation-token-revoked",3));
  const capture = retainGitHubObservations(clock,deadline,()=>{});
  const entry = { original:contents,current:async()=>{},token:async()=>"synthetic-original" };
  const physical: string[] = [];
  let permitted = false,reassigned = false,missing = false;
  const repository = { id:60,name:"repo",owner:{ id:40,login:"team" },private:true,visibility:"private",default_branch:"main",archived:false };
  const send = async (url:URL) => {
    physical.push(url.pathname+url.search);
    if (url.pathname === "/repositories/60") return Response.json(repository);
    if (url.pathname === "/repos/team/repo") {
      return missing ? new Response(null,{ status:404 }) : Response.json({ ...repository,id:reassigned ? 61 : repository.id });
    }
    return permitted ? Response.json([{ name:"main" }]) : new Response(null,{ status:403 });
  };
  const deps = { send,current:()=>{},reserve:vi.fn() };
  capture.remember(entry);
  await expect(capture.observe(approved,deps)).resolves.toEqual({ outcome:"effective-permission-denied",dispatched:3 });
  permitted = true;
  capture.remember(entry);
  await expect(capture.observe(approved,deps)).resolves.toEqual({ outcome:"accepted",dispatched:3 });
  reassigned = true;
  capture.remember(entry);
  await expect(capture.observe(approved,deps)).resolves.toEqual({ outcome:"inconclusive",dispatched:3 });
  permitted = false;
  capture.remember(entry);
  await expect(capture.observe(approved,deps)).resolves.toEqual({ outcome:"inconclusive",dispatched:3 });
  missing = true;
  capture.remember(entry);
  await expect(capture.observe(approved,deps)).resolves.toEqual({ outcome:"inconclusive",dispatched:3 });
  const probes = ["/repositories/60","/repos/team/repo/branches?per_page=1","/repos/team/repo"];
  expect(physical).toEqual(Array.from({ length:5 },()=>probes).flat());
  expect(deps.reserve).toHaveBeenCalledTimes(15);
});

it("refuses a retry over budget and keeps physical ownership through late completion",async () => {
  const capture = retainGitHubObservations(clock,deadline,() => {});
  const first = { original,current:async () => {},token:async () => "synthetic-original" };
  const second = { ...first,original:{ ...original,baselineAttemptId:"second-attempt" } };
  const approval = verifyGitHubObservation(authorize());
  const next = verifyGitHubObservation(authorize(second.original));
  const partition = verifyGitHubObservation(authorize({ ...original,partition:"contents" },"installation-token-revoked",3));
  const reserve = vi.fn(),current = () => {};
  capture.remember(first);
  capture.remember(second);
  const rejected = vi.fn(async () => new Response(null,{ status:503 }));
  await expect(capture.observe(partition,{ send:rejected, current,reserve })).rejects.toThrow();
  await expect(capture.observe(approval,{ send:rejected,current,reserve })).resolves.toEqual({ outcome:"inconclusive",dispatched:1 });
  expect(rejected).toHaveBeenCalledTimes(1);

  capture.remember(first);
  const cancel = new AbortController();
  let notify!: () => void,settle!: (value: Response) => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const late = new Promise<Response>(resolve => { settle = resolve; });
  const send = vi.fn(() => { notify(); return late; });
  const observed = capture.observe(approval,{ send,current,reserve,signal:cancel.signal });
  await entered;
  await expect(capture.observe(next,{ send,current,reserve })).rejects.toThrow();
  cancel.abort();
  await expect(observed).resolves.toMatchObject({ dispatched:1 });
  await expect(capture.observe(next,{ send,current,reserve })).rejects.toThrow();
  settle(new Response(null,{ status:401 }));
  await new Promise<void>(resolve => setImmediate(resolve));
  await expect(capture.observe(next,{ send:rejected,current,reserve })).resolves.toMatchObject({ dispatched:1 });
  expect(send).toHaveBeenCalledTimes(1);
});
