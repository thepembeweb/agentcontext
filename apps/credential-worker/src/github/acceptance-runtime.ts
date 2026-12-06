import { AsyncLocalStorage } from "node:async_hooks";
import { createHash,type KeyObject } from "node:crypto";
import type { Clock } from "@agentcontext/ports";
import { verifyGitHubObservation } from "./acceptance-observation";
import { claimGitHubAcceptanceBudget } from "./acceptance-budget";
import { verifyGitHubDeployment,verifyGitHubDeploymentApprovalKey,type GitHubObservedHost } from "./acceptance-deployment";
import { verifyGitHubApproval,type GitHubDeploymentPlan } from "./acceptance-plan";
import { GitHubFailure } from "./transport";

export type GitHubAcceptancePhase = GitHubDeploymentPlan["allocations"][number]["phase"];
type Budget = Awaited<ReturnType<typeof claimGitHubAcceptanceBudget>>;
type CanonicalOperation = "execute" | "snapshot";
type CurrentRecord = { value: unknown; current(): boolean };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const deny = (): never => { throw new GitHubFailure("authority-denied"); };

/** Only the protected process constructs this gate. Verification callbacks run with its protected mounts. */
export async function openGitHubAcceptanceRuntime(input: {
  plan: GitHubDeploymentPlan;
  manifest: CurrentRecord;
  bootstrapApproval: CurrentRecord;
  verifier: KeyObject;
  reviewer: KeyObject;
  prestart: CurrentRecord;
  clock: Clock;
  nonce(): string;
  hostMode: GitHubObservedHost["mode"];
  ledger?: string;
}) {
  const { plan,manifest: manifestFile,bootstrapApproval,verifier,reviewer,prestart,clock } = input;
  const { manifest,digest: deploymentDigest } = verifyGitHubDeployment(manifestFile.value,plan);
  verifyGitHubDeploymentApprovalKey(manifest,verifier);
  const nonce = input.nonce();
  if (!/^[a-f0-9]{64}$/u.test(nonce)) deny();
  const prestartDigest = digest(prestart.value);
  const bootPhase = verifyGitHubApproval(bootstrapApproval.value,plan,clock.now(),verifier).phase;
  if (bootPhase !== "protected-bootstrap" && bootPhase !== "recovery-bootstrap") deny();
  const recovery = bootPhase === "recovery-bootstrap";
  let closed = false;
  const current = () => !closed && manifestFile.current() && prestart.current() && bootstrapApproval.current();
  const claim = { plan,manifest,verifier,clock,...(input.ledger && { ledger: input.ledger }) };
  const bootBudget = await claimGitHubAcceptanceBudget({ ...claim,approval: bootstrapApproval.value,current });
  const bootstrap = Object.freeze({ nonce,startedAt: clock.now().getTime(),prestartDigest });
  const scope = new AsyncLocalStorage<Budget>();
  const diagnosticScope = new AsyncLocalStorage<Budget>();
  const admissionScope = new AsyncLocalStorage<CanonicalOperation | "inspection">();
  const canonicalAdmissions = new WeakMap<Budget,Set<CanonicalOperation>>();
  let provider: { digest: string; current(): boolean } | undefined;
  let active: Budget | undefined;
  let changing = false;
  let activated = false;
  let observedHostCurrent: (() => boolean) | undefined;
  const livePhase = () => {
    try { active?.assertCurrent(); return active?.phase; }
    catch { active = undefined; return undefined; }
  };
  const assertCurrent = () => {
    const phase = scope.getStore();
    if (!phase || phase !== active) return deny();
    try { phase.assertCurrent(); }
    catch (error) { active = undefined; throw error; }
    return phase;
  };
  function reserve(provider: "github" | "selected-provider-aws") {
    const budget = assertCurrent(), operation = admissionScope.getStore();
    if (operation === "inspection") return deny();
    if (provider === "github" && ["agent-execution","knowledge-ingestion","restart-recovery"].includes(budget.phase) &&
        (!operation || !canonicalAdmissions.get(budget)?.has(operation))) deny();
    budget.reserve(provider);
  }

  return {
    manifest,deploymentDigest,bootstrap,
    health() {
      if (livePhase()) return { bootNonce: nonce,stage: "operational" as const };
      if (!activated) {
        try {
          bootBudget.assertCurrent();
          return { bootNonce: nonce,stage: "bootstrap" as const };
        } catch { /* Expired or withdrawn bootstrap authority. */ }
      }
      return { bootNonce: nonce,stage: "withdrawn" as const };
    },
    livePhase,
    assertCurrent: () => { assertCurrent(); },
    reserveGitHub: () => reserve("github"),
    reserveSelectedProvider() {
      const diagnostic = diagnosticScope.getStore();
      if (diagnostic) diagnostic.reserve("selected-provider-aws");
      else reserve("selected-provider-aws");
    },

    async verifySelectedProvider(record: CurrentRecord, observe: (reserve: () => void) => Promise<string>) {
      if (active || provider || changing || verifyGitHubApproval(record.value,plan,clock.now(),verifier).phase !== (recovery ? "recovery-provider" : "selected-provider")) deny();
      bootBudget.assertCurrent();
      changing = true;
      try {
        const canary = await claimGitHubAcceptanceBudget({
          ...claim,approval: record.value,current: () => current() && record.current()
        });
        const confirmation = await observe(() => canary.reserve("selected-provider-aws"));
        canary.assertCurrent();
        if (!/^[a-f0-9]{64}$/u.test(confirmation)) deny();
        provider = {
          digest: digest(["agentcontext-github-provider-confirmation-v1",deploymentDigest,bootstrap,manifest.provider,
            manifest.providerConfigurationDigest,canary.runId,confirmation,canary.counts]),
          current: () => record.current()
        };
        return { digest: provider.digest,counts: canary.counts };
      } finally { changing = false; }
    },

    async activate(approval: CurrentRecord,evidence: CurrentRecord,authenticatedIsolationDigest?:string) {
      if (!provider || changing) return deny();
      const verified = provider;
      const phase = verifyGitHubApproval(approval.value,plan,clock.now(),verifier).phase;
      if (["protected-bootstrap","recovery-bootstrap","selected-provider","recovery-provider","upstream-observation"].includes(phase) ||
          (recovery ? phase !== "restart-recovery" && phase !== "local-withdrawal" : phase === "restart-recovery")) deny();
      changing = true;
      try {
        const candidate = await claimGitHubAcceptanceBudget({
          ...claim,approval: approval.value,
          current: () => current() && approval.current() && evidence.current() && verified.current(),
          ...(phase !== "local-withdrawal" && { activation: {
            reviewer,evidence: evidence.value,bootstrap,verifiedProviderDigest: verified.digest,hostMode: input.hostMode,
            authenticatedIsolationDigest: authenticatedIsolationDigest ?? deny()
          } })
        });
        candidate.assertCurrent();
        active = candidate;
        if (phase !== "local-withdrawal") {
          observedHostCurrent = () => {
            try { candidate.assertCurrent(); return true; }
            catch { return false; }
          };
        }
        activated = true;
        return candidate.phase;
      } finally { changing = false; }
    },

    async observe<T>(approval: CurrentRecord,observation: CurrentRecord,
      work: (original: ReturnType<typeof verifyGitHubObservation>,authority: { current(): void; reserve(): void }) => Promise<T>) {
      if (!provider || changing || !activated || !observedHostCurrent?.()) return deny();
      const hostCurrent = observedHostCurrent;
      const confirmed = provider;
      const original = verifyGitHubObservation({ plan,deploymentDigest,approval:approval.value,
        observation:observation.value,verifier,clock });
      changing = true;
      active = undefined;
      try {
        const budget = await claimGitHubAcceptanceBudget({ ...claim,approval: approval.value,observation: observation.value,
          current: () => current() && approval.current() && observation.current() && confirmed.current() && hostCurrent() });
        const result = await diagnosticScope.run(budget,() =>
          work(original,{ current: budget.assertCurrent,reserve: () => budget.reserve("github") }));
        budget.assertCurrent();
        return { result,counts: budget.counts };
      } finally { changing = false; }
    },

    async withCanonicalAdmission<T>(operation:CanonicalOperation,verify:()=>Promise<void>,work:()=>Promise<T>) {
      const budget = assertCurrent();
      if (admissionScope.getStore() !== undefined ||
          (budget.phase !== "restart-recovery" && budget.phase !== (operation === "execute" ? "agent-execution" : "knowledge-ingestion"))) deny();
      let completed = canonicalAdmissions.get(budget);
      if (!completed) {
        completed = new Set<CanonicalOperation>();
        canonicalAdmissions.set(budget,completed);
      }
      if (!completed.has(operation)) {
        await admissionScope.run("inspection",verify);
        assertCurrent();
        completed.add(operation);
        console.log(JSON.stringify({ event:"github-canonical-isolation",phase:budget.phase,operation }));
      }
      return admissionScope.run(operation,work);
    },

    async run<T>(phases: readonly GitHubAcceptancePhase[],work: () => Promise<T>): Promise<T> {
      const budget = active;
      if (!budget || !phases.includes(budget.phase) || changing) return deny();
      return scope.run(budget,async () => {
        assertCurrent();
        const result = await work();
        assertCurrent();
        return result;
      });
    },

    close() { closed = true; active = undefined; }
  };
}

export type GitHubAcceptanceRuntime = Awaited<ReturnType<typeof openGitHubAcceptanceRuntime>>;
