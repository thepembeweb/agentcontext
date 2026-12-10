import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { canonicalJson } from "@agentcontext/domain";
import { claimGitHubAcceptanceBudget } from "./acceptance-budget";
import { verifyGitHubActivation } from "./acceptance-activation";
import { githubDeploymentScopeDigest, offlineGitHubPlan, type GitHubDeploymentPlan } from "./acceptance-plan";
import { describeGitHubDeployment, verifyGitHubDeployment } from "./acceptance-deployment";
import { GitHubFailure,GitHubTransport } from "./transport";
import { verifyGitHubCanonicalAdmission } from "./acceptance-isolation";
import { openGitHubAcceptanceRuntime } from "./acceptance-runtime";

const draft: GitHubDeploymentPlan = {
  version: 2, baseline: "b".repeat(40), candidate: "a".repeat(40), campaign: "test",
  deployment: "local", provider: "aws-secrets-manager", deploymentManifestDigest: "c".repeat(64),
  deadline: "2027-01-02T00:00:00Z", maxRequests: 4,
  scope: {
    organisationId: "engineering", accountId: 40, repositoryIds: [60,61], excludedRepositoryId: 62,
    installationId: 30, patUserId: 50, agentWorkspaceId: "agents", knowledgeWorkspaceId: "knowledge",
    appId: 20, appKeyFingerprint: "d".repeat(64), executionStrategy: "scripted-repository-investigator"
  },
  allocations: [
    { phase: "protected-bootstrap", runId: "bootstrap", maxRequests: 0 },
    { phase: "selected-provider", runId: "provider", maxRequests: 1 },
    { phase: "managed-app", runId: "managed", maxRequests: 2 },
    { phase: "agent-execution", runId: "execution", maxRequests: 1 }
  ]
};
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keyDigest = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
const reviewer = generateKeyPairSync("ed25519");
const isolationKey = createHash("sha256").update(reviewer.publicKey.export({ type: "spki", format: "der" })).digest("hex");

function bindManifest(unbound: GitHubDeploymentPlan) {
  const hash = (c: string) => c.repeat(64);
  const edge = {
    image: "sha256:" + hash("3"), uid: "10003:10001", mounts: hash("e"), origin: "https://fixture.example",
    tlsCertificateDigest: hash("a"), routeConfigurationDigest: hash("b")
  };
  const { digest, manifest } = describeGitHubDeployment({
    version: 1, deployment: unbound.deployment, candidate: unbound.candidate, baseline: unbound.baseline,
    scopeDigest: githubDeploymentScopeDigest(unbound), provider: unbound.provider, providerConfigurationDigest: hash("c"),
    ordinary: { image: "sha256:" + hash("1"), uid: "10001:10001", mongoRole: hash("1"), mounts: hash("2") },
    protectedWorker: { image: "sha256:" + hash("2"), uid: "10002:10001", mongoRole: hash("3"), mounts: hash("4") },
    edge, networkPolicyDigest: hash("5"),
    channel: { socket: "/run/github-acceptance/worker.sock", authenticationDigest: hash("6") },
    appConfigurationDigest: hash("7"), appKeyFingerprint: unbound.scope.appKeyFingerprint,
    sourceKey: hash("8"), evidenceKey: hash("9"), operatorKey: keyDigest, isolationKey
  });
  return { manifest, plan: { ...unbound, deploymentManifestDigest: digest } };
}
const { manifest, plan } = bindManifest(draft);
const deadline = "2027-01-01T01:00:00Z";
let ledger: string;
let now: Date;
const clock = { now: () => now };
const future = () => new Date("2027-01-01T00:00:00Z");

beforeEach(async () => {
  ledger = await mkdtemp(join(await realpath(tmpdir()),"github-ledger-"));
  now = future();
});
afterEach(async () => { await rm(ledger, { recursive: true, force: true }); });

function approved(item = plan.allocations[2]!, approvalId = item.runId, candidate = plan) {
  const { digest } = offlineGitHubPlan(candidate);
  const { phase, runId } = item;
  const category = phase === "selected-provider" || phase === "recovery-provider" ? "provider-verification" :
    phase === "protected-bootstrap" || phase === "recovery-bootstrap" ? "bootstrap" : "live-execution";
  const bytes = Buffer.from(JSON.stringify(["agentcontext-github-acceptance-v2", approvalId, digest, phase, runId, deadline, category]));
  return { approvalId, digest, phase, runId, deadline, category, signature: sign(null, bytes, privateKey).toString("base64url") };
}
function claim(approval = approved(), current = () => true, deployment = { plan, manifest }, verifier = publicKey) {
  const local = approval.phase === "protected-bootstrap" || approval.phase === "selected-provider";
  return claimGitHubAcceptanceBudget({ ...deployment, approval, verifier, clock, current, ledger,
    ...(!local && { activation: { bootstrap: boot,verifiedProviderDigest: canary,authenticatedIsolationDigest:authenticatedDigest,reviewer: reviewer.publicKey,hostMode:"isolated-fixture",
      evidence: attestation(approval,deployment.manifest) } }) });
}

it("admits one of two concurrent claims and rejects a fresh signature for the spent allocation", async () => {
  const claims = await Promise.allSettled([claim(),claim()]);
  expect(claims.map(item => item.status).sort()).toEqual(["fulfilled","rejected"]);
  await expect(claim(approved(plan.allocations[2],"another-approval"))).rejects.toThrow();
});

it("rejects replay from a fresh OS process using the same protected ledger", async () => {
  await claim();
  const modulePath = new URL("./acceptance-budget.ts", import.meta.url).href;
  const code = `
    import { createPublicKey } from 'node:crypto';
    import { claimGitHubAcceptanceBudget } from ${JSON.stringify(modulePath)};
    const { plan, manifest, approval, verifier, ledger, now, activation } = JSON.parse(process.argv[1]);
    await claimGitHubAcceptanceBudget({ plan, manifest, approval, verifier: createPublicKey(verifier), ledger,
      activation: { ...activation,reviewer: createPublicKey(activation.reviewer) },
      clock: { now: () => new Date(now) }, current: () => true }).then(
        () => { process.stdout.write('accepted'); },
        error => { process.stdout.write(String(error.code)); }
      );
  `;
  const argv = JSON.stringify({ plan, manifest, approval: approved(), ledger,
    verifier: publicKey.export({ type: "spki", format: "pem" }), now: now.toISOString(),
    activation: { bootstrap: boot,verifiedProviderDigest: canary,authenticatedIsolationDigest:authenticatedDigest,hostMode:"isolated-fixture",reviewer: reviewer.publicKey.export({ type: "spki",format: "pem" }),
      evidence: attestation() } });
  const child = await promisify(execFile)(process.execPath, ["--import", "tsx/esm", "--input-type=module", "--eval", code, argv]);
  expect(child.stdout).toBe("EEXIST");
});

it("retains partial claims and makes the campaign allocation table immutable", async () => {
  await claim();
  const [file] = (await readdir(ledger)).filter(name => name.endsWith(".claim"));
  await writeFile(join(ledger,file!), "");
  await expect(claim()).rejects.toThrow();
  const changed = bindManifest({ ...plan, maxRequests: plan.maxRequests + 1 });
  await expect(claim(approved(plan.allocations[2], "other", changed.plan), () => true, changed)).rejects.toThrow("allocation changed");
});

it("rejects reused approval identities across phases", async () => {
  await claim(approved(plan.allocations[2], "shared-approval"));
  await expect(claim(approved(plan.allocations[3], "shared-approval"))).rejects.toThrow();
  await expect(claim(approved(plan.allocations[3], "new-approval"))).rejects.toThrow();
});

it("denies wrong keys, signatures, runs and signed scope mismatches before claiming", async () => {
  const approval = approved();
  await expect(claim(approval, () => true, { plan, manifest }, generateKeyPairSync("ed25519").publicKey)).rejects.toThrow("key does not match");
  await expect(claim({ ...approval, signature: "A".repeat(86) })).rejects.toThrow("Invalid approval signature");
  await expect(claim({ ...approval, runId: "another-run" })).rejects.toThrow();
  for (const changed of [
    { ...plan, candidate: "0".repeat(40) },
    { ...plan, deployment: "other" },
    { ...plan, provider: "mongodb" as const, allocations: plan.allocations.filter(item => item.phase !== "selected-provider") },
    { ...plan, scope: { ...plan.scope, repositoryIds: [60] } }
  ]) await expect(claim(approval, () => true, bindManifest(changed))).rejects.toThrow();
  expect(await readdir(ledger)).toEqual([]);
});

it("rejects deployment manifest substitution and overlapping signing or workload identities", () => {
  expect(verifyGitHubDeployment(manifest,plan).digest).toBe(plan.deploymentManifestDigest);
  expect(() => verifyGitHubDeployment({ ...manifest, networkPolicyDigest: "0".repeat(64) },plan)).toThrow("does not match");
  expect(() => describeGitHubDeployment({ ...manifest, operatorKey: manifest.sourceKey })).toThrow("identities overlap");
  expect(() => describeGitHubDeployment({ ...manifest, edge: { ...manifest.edge, uid: "10001:20001" } })).toThrow("identities overlap");
});

it("separates bootstrap, selected-provider and managed budgets with exact aggregate accounting", async () => {
  const bootstrap = await claim(approved(plan.allocations[0]));
  const provider = await claim(approved(plan.allocations[1]));
  const managed = await claim();
  expect(() => bootstrap.reserve("github")).toThrow();
  expect(() => bootstrap.reserve("selected-provider-aws")).toThrow();
  expect(() => provider.reserve("github")).toThrow();
  provider.reserve("selected-provider-aws");
  managed.reserve("selected-provider-aws");
  managed.reserve("github");
  expect(() => managed.reserve("github")).toThrow("allocation exhausted");
  expect(managed.counts).toEqual({ github: 1, "selected-provider-aws": 1 });
  expect(provider.counts).toEqual({ github: 0, "selected-provider-aws": 1 });
  expect(() => offlineGitHubPlan({ ...plan, maxRequests: 3 })).toThrow();
});

it("fences reservation on withdrawal and the exclusive deadline without restoring a spent claim", async () => {
  let current = true;
  const budget = await claim(approved(), () => current);
  budget.reserve("github");
  current = false;
  expect(() => budget.reserve("github")).toThrow("authority unavailable");
  current = true;
  expect(() => budget.reserve("github")).toThrow("authority unavailable");
  now = new Date(deadline);
  expect(() => budget.reserve("github")).toThrow("authority unavailable");
  await expect(claim()).rejects.toThrow("deadline");
  now = future();
  await expect(claim()).rejects.toThrow();
  expect(budget.counts.github).toBe(1);
});

const boot = { nonce: "e".repeat(64),startedAt: Date.parse("2027-01-01T00:00:00Z")-100,prestartDigest: "f".repeat(64) };
const canary = "0".repeat(64);
const authenticatedDigest = "9".repeat(64);
function attestation(grant = approved(), deploymentManifest = manifest, origin = boot, providerDigest = canary) {
  const active = {
    noToken: "denied",wrongToken: "denied",wrongDeployment: "denied",wrongScope: "denied",
    wrongOrganisation: "denied",wrongWorkspace: "denied",
    wrongOperation: "denied",malformedReceipt: "denied",malformedSourceRevision: "denied",forgedPublication: "denied",
    browserChannel: "denied",ordinaryPat: "denied",normalRead: "denied"
  };
  const observe = ({ image,uid,mounts }: { image:string;uid:string;mounts:string },marker:string) =>
    ({ image,uid,mounts,container:marker.repeat(64) });
  const evidence = { version: 2,deploymentDigest: describeGitHubDeployment(deploymentManifest).digest,bootNonce: origin.nonce,
    approvalId: grant.approvalId,phase: grant.phase,runId: grant.runId,bootStartedAt: origin.startedAt,
    observedAt: clock.now().getTime(),expiresAt: clock.now().getTime()+1000,prestartDigest: origin.prestartDigest,
    host: { mode:"isolated-fixture",candidate:deploymentManifest.candidate,ordinary:observe(deploymentManifest.ordinary,"1"),
      protectedWorker:observe(deploymentManifest.protectedWorker,"2"),edge:observe(deploymentManifest.edge,"3"),
      networkPolicyDigest:deploymentManifest.networkPolicyDigest },selectedProviderDigest: providerDigest,active,
    authenticated: { bootNonce:origin.nonce,digest:authenticatedDigest,authenticated:{
      wrongConnector:"denied",wrongRepository:"denied",wrongAttempt:"denied",wrongSourceRevision:"denied"
    } } };
  return { ...evidence,signature: sign(null,Buffer.from(canonicalJson(["agentcontext-github-isolation-evidence-v3",evidence])),
    reviewer.privateKey).toString("base64url") };
}
function activation(evidence: unknown = attestation()) {
  return { plan,manifest,approval: approved(),verifier: publicKey,reviewer: reviewer.publicKey,evidence,hostMode:"isolated-fixture" as const,
    bootstrap: boot,verifiedProviderDigest: canary,authenticatedIsolationDigest:authenticatedDigest,clock,current: () => true,ledger };
}
function claimGitHubLiveActivation(input: ReturnType<typeof activation>) {
  const { bootstrap,verifiedProviderDigest,authenticatedIsolationDigest,reviewer,evidence,hostMode,...claim } = input;
  return claimGitHubAcceptanceBudget({ ...claim,activation: { bootstrap,verifiedProviderDigest,authenticatedIsolationDigest,reviewer,evidence,hostMode } });
}

it("requires signed current isolation evidence and the verified selected-provider identity before claiming", async () => {
  const request = activation();
  await expect(claimGitHubLiveActivation({ ...request,evidence: null })).rejects.toThrow();
  await expect(claimGitHubLiveActivation({ ...request,verifiedProviderDigest: "9".repeat(64) })).rejects.toThrow();
  await expect(claimGitHubLiveActivation({ ...request,bootstrap: { ...boot,nonce: "9".repeat(64) } })).rejects.toThrow();
  await expect(claimGitHubLiveActivation({ ...request,reviewer: publicKey })).rejects.toThrow();
  const evidence = attestation();
  await expect(claimGitHubLiveActivation({ ...request,evidence: { ...evidence,active: { ...evidence.active,normalRead: "timeout" } } })).rejects.toThrow();
  await expect(claimGitHubLiveActivation({ ...request,evidence: { ...evidence,signature: "A".repeat(86) } })).rejects.toThrow();
  expect(verifyGitHubActivation(request)).toMatchObject({ phase: "managed-app",runId: "managed" });
  expect(await readdir(ledger)).toEqual([]);
  const budget = await claimGitHubLiveActivation(request);
  budget.reserve("github");
  now = new Date(evidence.expiresAt);
  expect(() => budget.reserve("github")).toThrow("authority unavailable");
  await expect(claimGitHubLiveActivation(request)).rejects.toThrow();
});

it("rejects missing, fixture-only and independently signed mismatched host evidence",() => {
  const { signature: _signature,...evidence } = attestation();
  const good = activation();
  const signed = (host:typeof evidence.host) => {
    const changed = { ...evidence,host };
    return { ...changed,signature:sign(null,Buffer.from(canonicalJson(["agentcontext-github-isolation-evidence-v3",changed])),
      reviewer.privateKey).toString("base64url") };
  };
  expect(() => verifyGitHubActivation({ ...good,hostMode:"linux-filtered" })).toThrow("Observed GitHub host");
  expect(() => verifyGitHubActivation({ ...good,evidence:{ ...evidence,host:undefined } })).toThrow();
  for (const host of [
    { ...evidence.host,networkPolicyDigest:"4".repeat(64) },
    { ...evidence.host,candidate:"4".repeat(40) },
    { ...evidence.host,ordinary:{ ...evidence.host.ordinary,image:"sha256:"+"4".repeat(64) } },
    { ...evidence.host,protectedWorker:{ ...evidence.host.protectedWorker,mounts:"6".repeat(64) } }
  ]) expect(() => verifyGitHubActivation({ ...good,evidence:signed(host) })).toThrow("Observed GitHub host");
});

it("requires operational evidence for a valid managed approval and rejects bootstrap and provider activation", async () => {
  const request = activation();
  const { plan,manifest,approval,verifier,clock,current } = request;
  await expect(claimGitHubAcceptanceBudget({ plan,manifest,approval,verifier,clock,current,ledger })).rejects.toThrow("own authority");
  for (const item of plan.allocations.slice(0,2)) {
    await expect(claimGitHubLiveActivation({ ...request,approval: approved(item) })).rejects.toThrow();
  }
  expect(await readdir(ledger)).toEqual([]);
});

const authority = () => ({ signal: new AbortController().signal, assertCurrent: async () => {} });
const request = { path: "/user", token: "synthetic-token", missing: "invalid-credential" as const };

it("gates physical dispatch through the signed bootstrap, provider and isolation sequence",async () => {
  const current = (value: unknown) => ({ value,current: () => true });
  const input = { plan,clock,ledger,verifier: publicKey,reviewer: reviewer.publicKey,hostMode:"isolated-fixture" as const,
    nonce: () => "1".repeat(64),manifest: current(manifest),prestart: current({ deploymentDigest: plan.deploymentManifestDigest }),
    bootstrapApproval: current(approved(plan.allocations[0])) };
  const gate = await openGitHubAcceptanceRuntime(input);
  const send = vi.fn(async () => Response.json({ id: 50 }));
  const upstream = new GitHubTransport(send,clock,gate.reserveGitHub);
  const dispatch = () => upstream.request(z.object({ id: z.number() }),request,authority());
  const grant = approved();
  expect(gate.health()).toMatchObject({ stage: "bootstrap" });
  await expect(openGitHubAcceptanceRuntime(input)).rejects.toThrow();
  await expect(dispatch()).rejects.toThrow();
  await expect(gate.activate(current(grant),current(attestation()))).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  const marker = await gate.verifySelectedProvider(current(approved(plan.allocations[1])),async reserve => {
    reserve();
    await expect(dispatch()).rejects.toThrow();
    return canary;
  });
  expect(marker.counts).toEqual({ github: 0,"selected-provider-aws": 1 });
  const evidence = attestation(grant,manifest,gate.bootstrap,marker.digest);
  await expect(gate.activate(current(grant),current({ ...evidence,selectedProviderDigest: canary }))).rejects.toThrow();
  let mounted = true;
  await expect(gate.activate(current(grant),current(evidence))).rejects.toThrow();
  await expect(gate.activate(current(grant),current(evidence),"8".repeat(64))).rejects.toThrow();
  await expect(gate.activate(current(grant),{ value: evidence,current: () => mounted },authenticatedDigest)).resolves.toBe("managed-app");
  await expect(gate.run(["agent-execution"],dispatch)).rejects.toThrow();
  await expect(gate.run(["managed-app"],dispatch)).resolves.toMatchObject({ data: { id: 50 } });
  await expect(gate.activate(current(grant),current(evidence))).rejects.toThrow();
  mounted = false;
  expect(gate.health()).toMatchObject({ stage: "withdrawn" });
  await expect(gate.run(["managed-app"],dispatch)).rejects.toThrow();
  mounted = true;
  expect(gate.health().stage).toBe("withdrawn");
  await expect(gate.run(["managed-app"],dispatch)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  gate.close();
});

it("boots recovery only under unused startup and provider claims without restoring spent allocations",async () => {
  const bound = bindManifest({ ...plan,maxRequests:6,allocations:[...plan.allocations,
    { phase:"recovery-bootstrap",runId:"recovery-boot",maxRequests:0 },
    { phase:"recovery-provider",runId:"recovery-provider",maxRequests:1 },
    { phase:"restart-recovery",runId:"recover",maxRequests:1 }] });
  const record = (value:unknown) => ({ value,current:()=>true });
  const approval = (phase:GitHubDeploymentPlan["allocations"][number]["phase"]) =>
    approved(bound.plan.allocations.find(item=>item.phase===phase)!,phase,bound.plan);
  const common = { plan:bound.plan,clock,ledger,verifier:publicKey,reviewer:reviewer.publicKey,hostMode:"isolated-fixture" as const,
    manifest:record(bound.manifest),prestart:record({ deploymentDigest:bound.plan.deploymentManifestDigest }) };
  const startup = (phase:"protected-bootstrap"|"recovery-bootstrap",nonce:string) => openGitHubAcceptanceRuntime({
    ...common,nonce:()=>nonce.repeat(64),bootstrapApproval:record(approval(phase))
  });
  await expect(startup("recovery-bootstrap","0")).rejects.toThrow();
  const first = await startup("protected-bootstrap","1");
  const canaryBefore = await first.verifySelectedProvider(record(approval("selected-provider")),async reserve=>{ reserve(); return canary; });
  const original = approval("managed-app");
  await first.activate(record(original),record(attestation(original,bound.manifest,first.bootstrap,canaryBefore.digest)),authenticatedDigest);
  await first.run(["managed-app"],async()=>first.reserveGitHub());
  first.close();
  await expect(startup("protected-bootstrap","2")).rejects.toThrow();
  const restarted = await startup("recovery-bootstrap","3");
  expect(restarted.health().stage).toBe("bootstrap");
  expect(restarted.bootstrap.nonce).not.toBe(first.bootstrap.nonce);
  await expect(restarted.verifySelectedProvider(record(approval("selected-provider")),async()=>canary)).rejects.toThrow();
  const verified = await restarted.verifySelectedProvider(record(approval("recovery-provider")),async reserve=>{ reserve(); return canary; });
  await expect(restarted.activate(record(original),record(attestation(original,bound.manifest,restarted.bootstrap,verified.digest)))).rejects.toThrow();
  const recovery = approval("restart-recovery");
  await expect(restarted.activate(record(recovery),record(attestation(recovery,bound.manifest,first.bootstrap,verified.digest)),authenticatedDigest)).rejects.toThrow();
  await restarted.activate(record(recovery),record(attestation(recovery,bound.manifest,restarted.bootstrap,verified.digest)),authenticatedDigest);
  const reserve = async () => restarted.reserveGitHub();
  await expect(restarted.run(["restart-recovery"],reserve)).rejects.toThrow();
  await expect(restarted.run(["restart-recovery"],()=>restarted.withCanonicalAdmission("execute",reserve,reserve))).rejects.toThrow();
  await expect(restarted.run(["restart-recovery"],()=>restarted.withCanonicalAdmission("execute",
    async () => restarted.reserveSelectedProvider(),reserve))).rejects.toThrow();
  await restarted.run(["restart-recovery"],()=>restarted.withCanonicalAdmission("execute",async()=>{},reserve));
  await expect(restarted.run(["restart-recovery"],()=>restarted.withCanonicalAdmission("execute",async()=>{},reserve)))
    .rejects.toThrow("allocation exhausted");
  await expect(startup("recovery-bootstrap","4")).rejects.toThrow();
  restarted.close();
});

it("requires explicit canonical denials and a successful positive admission",async () => {
  const admit = vi.fn(async (value:string) => {
    if (value === "unavailable") throw new GitHubFailure("unavailable");
    if (value === "denied") throw new GitHubFailure("authority-denied");
  });
  await expect(verifyGitHubCanonicalAdmission(admit,"valid",["denied"])).resolves.toBeUndefined();
  expect(admit.mock.calls).toEqual([["valid"],["denied"]]);
  admit.mockClear();
  await expect(verifyGitHubCanonicalAdmission(admit,"valid",["unexpectedly admitted"])).rejects.toThrow("unavailable");
  await expect(verifyGitHubCanonicalAdmission(admit,"valid",["unavailable"])).rejects.toThrow("unavailable");
  admit.mockClear();
  await expect(verifyGitHubCanonicalAdmission(admit,"denied",["mutation"])).rejects.toThrow("authority-denied");
  expect(admit.mock.calls).toEqual([["denied"]]);
});

it("withdraws bootstrap health when the signed bootstrap authorization expires",async () => {
  const record = (value: unknown) => ({ value,current: () => true });
  const gate = await openGitHubAcceptanceRuntime({ plan,clock,ledger,verifier: publicKey,reviewer: reviewer.publicKey,hostMode:"isolated-fixture",
    nonce: () => "1".repeat(64),manifest: record(manifest),prestart: record({ deploymentDigest: plan.deploymentManifestDigest }),
    bootstrapApproval: record(approved(plan.allocations[0])) });
  expect(gate.health().stage).toBe("bootstrap");
  now = new Date(deadline);
  expect(gate.health().stage).toBe("withdrawn");
  await expect(gate.verifySelectedProvider(record(approved(plan.allocations[1])),async () => canary)).rejects.toThrow();
  gate.close();
});

it("charges lost responses and real GET retries before dispatch and refuses a third physical request", async () => {
  const budget = await claim();
  const dispatch = vi.fn().mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce(Response.json({ id: 50 }));
  const transport = new GitHubTransport(dispatch, clock, () => budget.reserve("github"));
  const schema = z.object({ id: z.number() });
  await expect(transport.request(schema, request, authority())).resolves.toMatchObject({ data: { id: 50 } });
  await expect(transport.request(schema, request, authority())).rejects.toMatchObject({ code: "unavailable" });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(budget.counts.github).toBe(2);
});

it("blocks bootstrap at the physical boundary and counts ambiguous token issuance once", async () => {
  const bootstrap = await claim(approved(plan.allocations[0]));
  const budget = await claim();
  const dispatch = vi.fn().mockRejectedValue(new Error("lost response"));
  const blocked = new GitHubTransport(dispatch, clock, () => bootstrap.reserve("github"));
  const transport = new GitHubTransport(dispatch, clock, () => budget.reserve("github"));
  await expect(blocked.request(z.unknown(), request, authority())).rejects.toThrow();
  expect(dispatch).toHaveBeenCalledTimes(0);
  await expect(transport.request(z.unknown(), {
    ...request, path: "/app/installations/30/access_tokens", body: {}, unknownIssuance: true
  }, authority())).rejects.toMatchObject({ code: "unknown-issuance" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(budget.counts.github).toBe(1);
});
