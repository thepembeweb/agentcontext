import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { createHash } from "node:crypto";
import { z } from "zod";
import { githubDeploymentScopeDigest, type GitHubDeploymentPlan } from "./acceptance-plan";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const image = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const uid = z.string().regex(/^[1-9][0-9]{0,8}:[1-9][0-9]{0,8}$/u);
const origin = z.string().max(512).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch { return false; }
});

export const gitHubDeploymentManifest = z.object({
  version: z.literal(1),
  deployment: id,
  candidate: sha,
  baseline: sha,
  scopeDigest: digest,
  provider: z.enum(["mongodb","aws-secrets-manager"]),
  providerConfigurationDigest: digest,
  ordinary: z.object({ image, uid, mongoRole: digest, mounts: digest }).strict(),
  protectedWorker: z.object({ image, uid, mongoRole: digest, mounts: digest }).strict(),
  edge: z.object({ image, uid, mounts: digest, origin, tlsCertificateDigest: digest, routeConfigurationDigest: digest }).strict(),
  networkPolicyDigest: digest,
  channel: z.object({ socket: z.literal("/run/github-acceptance/worker.sock"), authenticationDigest: digest }).strict(),
  appConfigurationDigest: digest,
  appKeyFingerprint: digest,
  sourceKey: digest,
  evidenceKey: digest,
  operatorKey: digest,
  isolationKey: digest
}).strict().superRefine(({ ordinary, protectedWorker, edge, sourceKey, evidenceKey, operatorKey, isolationKey }, context) => {
  const workloads = [ordinary,protectedWorker,edge];
  if (new Set(workloads.map(item => item.image)).size !== workloads.length ||
    new Set(workloads.map(item => item.uid.split(":")[0])).size !== workloads.length ||
    ordinary.mongoRole === protectedWorker.mongoRole ||
    new Set([sourceKey,evidenceKey,operatorKey,isolationKey]).size !== 4) {
    context.addIssue({ code: "custom", message: "Deployment workload, role or signing identities overlap" });
  }
});

export type GitHubDeploymentManifest = z.output<typeof gitHubDeploymentManifest>;

const observedWorkload = z.object({
  container: digest,image,uid,mounts: digest
}).strict();
export const githubObservedHost = z.object({
  mode: z.enum(["isolated-fixture","linux-filtered"]),
  candidate: sha,
  ordinary: observedWorkload,protectedWorker: observedWorkload,edge: observedWorkload,
  networkPolicyDigest: digest
}).strict();
export type GitHubObservedHost = z.output<typeof githubObservedHost>;

export function verifyGitHubObservedHost(raw: unknown,manifest: GitHubDeploymentManifest,
  mode: GitHubObservedHost["mode"]) {
  const observed = githubObservedHost.parse(raw);
  const workloads = ["ordinary","protectedWorker","edge"] as const;
  if (observed.mode !== mode || observed.candidate !== manifest.candidate || observed.networkPolicyDigest !== manifest.networkPolicyDigest ||
      new Set(workloads.map(workload => observed[workload].container)).size !== workloads.length ||
      workloads.some(workload => observed[workload].image !== manifest[workload].image ||
        observed[workload].uid !== manifest[workload].uid || observed[workload].mounts !== manifest[workload].mounts)) {
    throw new Error("Observed GitHub host does not match the approved deployment");
  }
  return observed;
}

export const gitHubIsolatedCollections = ["secret_material","secret_material_metadata","secret_vault","secret_vault_fence"] as const;
const prestartObservation = z.object({
  deploymentDigest: digest,scopeDigest: digest,observedAt: TimestampDto,
  mongoRole: digest,mountsAbsent: z.literal(true),ambientCredentialsAbsent: z.literal(true),mongoSecretsDenied: z.literal(true),
  collections: z.array(z.object({ collection: z.enum(gitHubIsolatedCollections),denied: z.literal(true) }).strict())
    .length(gitHubIsolatedCollections.length),
  activeIsolation: z.literal("not-verified"),networkIsolation: z.literal("not-verified")
}).strict();

export function verifyGitHubPrestartObservation(value: unknown,manifest: GitHubDeploymentManifest,deploymentDigest: string,now: Date) {
  const observed = prestartObservation.parse(value);
  if (observed.deploymentDigest !== deploymentDigest || observed.scopeDigest !== manifest.scopeDigest ||
      observed.mongoRole !== manifest.ordinary.mongoRole ||
      !(Date.parse(observed.observedAt) <= now.getTime() && now.getTime()-Date.parse(observed.observedAt) <= 10*60_000) ||
      new Set(observed.collections.map(entry => entry.collection)).size !== gitHubIsolatedCollections.length)
    throw new Error("GitHub pre-start isolation evidence unavailable");
  return observed;
}

export function githubDeploymentConfigurationHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function describeGitHubDeployment(value: unknown) {
  const manifest = gitHubDeploymentManifest.parse(value);
  const digest = createHash("sha256")
    .update(JSON.stringify(["agentcontext-github-deployment-manifest-v1",manifest])).digest("hex");
  return { manifest, digest };
}

/** Offline verification of signed-plan bindings. Provisioning and active isolation require separately observed evidence. */
export function verifyGitHubDeployment(value: unknown, plan: GitHubDeploymentPlan) {
  const result = describeGitHubDeployment(value);
  const { manifest, digest } = result;
  if (digest !== plan.deploymentManifestDigest || manifest.deployment !== plan.deployment ||
    manifest.candidate !== plan.candidate || manifest.baseline !== plan.baseline || manifest.provider !== plan.provider ||
    manifest.scopeDigest !== githubDeploymentScopeDigest(plan) || manifest.appKeyFingerprint !== plan.scope.appKeyFingerprint) {
    throw new Error("GitHub deployment manifest does not match the plan");
  }
  return result;
}

export function verifyGitHubDeploymentApprovalKey(manifest: GitHubDeploymentManifest, verifier: import("node:crypto").KeyObject) {
  if (verifier.type !== "public" || verifier.asymmetricKeyType !== "ed25519" ||
    createHash("sha256").update(verifier.export({ type: "spki", format: "der" })).digest("hex") !== manifest.operatorKey) {
    throw new Error("GitHub approval key does not match the deployment");
  }
}
