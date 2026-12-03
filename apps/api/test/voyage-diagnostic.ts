import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { estimateMicroUsd,tokenBound,voyageV1 } from "@agentcontext/domain";
import { createVoyageReranker,voyageRerankEndpoint,VoyageRerankError } from "../src/voyage-reranker";
import { journalFixture } from "./live-retrieval-journal";

export async function runVoyageDiagnostic(env: NodeJS.ProcessEnv,head: string,dispatch = globalThis.fetch) {
  const maxMicroUsd = Number(env.M67_MAX_MICRO_USD);
  if (env.M67_VOYAGE_DIAGNOSTIC !== "approved" || env.M67_MAX_REQUESTS !== "1" ||
      !/^[0-9a-f]{40}$/u.test(head) || env.M67_VOYAGE_APPROVED_SHA !== head ||
      !/^[1-9][0-9]*$/u.test(env.M67_MAX_MICRO_USD ?? "") || !Number.isSafeInteger(maxMicroUsd))
    return { outcome: "refused",reason: "approval_required",requests: 0 };

  const { query,markdown,corpus } = journalFixture;
  const tokenCeiling = tokenBound(query)+tokenBound(markdown);
  const reservation = estimateMicroUsd(tokenCeiling,voyageV1.microUsdPerMillion);
  if (reservation > maxMicroUsd) return { outcome: "refused",reason: "budget_insufficient",requests: 0 };

  const startedUtc = new Date().toISOString();
  const evidence = { head,corpus,endpoint: voyageRerankEndpoint,model: voyageV1.model,pricing: voyageV1.pricing,billingUnit: voyageV1.billingUnit,
    startedUtc,maxRequests: 1,maxMicroUsd,tokenCeiling };
  let requests = 0;
  let metadata: { httpStatus: number | null; requestIdSha256: string | null } | undefined;
  const send: typeof fetch = (url,init) => {
    if (requests === 1) throw new Error("Voyage diagnostic request limit reached");
    requests++;
    return dispatch(url,init);
  };
  try {
    const adapter = createVoyageReranker(() => env.VOYAGE_API_KEY,send,response => { metadata = response; });
    const { tokens } = await adapter.rank(query,[markdown],new AbortController().signal);
    const estimatedMicroUsd = tokens === null ? null : estimateMicroUsd(tokens,voyageV1.microUsdPerMillion);
    const outcome = tokens === null ? "usage_unknown" : tokens === 0 ? "usage_zero" :
      tokens > tokenCeiling ? "usage_exceeds_bound" : "passed";
    return { ...evidence,outcome,finishedUtc: new Date().toISOString(),requests,reservedMicroUsd: reservation,
      ...metadata,processedTokens: tokens,estimatedMicroUsd };
  } catch (error) {
    return { ...evidence,outcome: "failed",finishedUtc: new Date().toISOString(),requests,
      reservedMicroUsd: requests === 0 ? 0 : reservation,processedTokens: null,estimatedMicroUsd: null,
      diagnostic: error instanceof VoyageRerankError ? error.diagnostic : { classification: "unexpected_diagnostic_failure" } };
  }
}

async function main() {
  const head = execFileSync("git",["rev-parse","HEAD"],{ encoding: "utf8",stdio: ["ignore","pipe","ignore"] }).trim();
  if (execFileSync("git",["status","--porcelain"],{ encoding: "utf8",stdio: ["ignore","pipe","ignore"] }).trim()) {
    console.log(JSON.stringify({ outcome: "refused",reason: "worktree_changed",requests: 0 }));
    process.exitCode = 1;
    return;
  }
  const result = await runVoyageDiagnostic(process.env,head);
  console.log(JSON.stringify(result));
  if (result.outcome !== "passed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => {
    console.log(JSON.stringify({ outcome: "failed",reason: "diagnostic_startup" }));
    process.exitCode = 1;
  });
}
