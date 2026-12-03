import { embeddingProfiles,estimateMicroUsd,retrievalLimits,voyageV1 } from "@agentcontext/domain";
import { PersistenceError } from "./errors";
import { issueSecret } from "./execution-unit";
import { KnowledgeRequest,KnowledgeRows,requireState,same } from "./knowledge-state";
import { fingerprint,type Row } from "./schema";

type Receipt = Row<"retrieval_operations">;
type Attempt = Pick<Receipt,"id"|"kind"|"profile"|"inputs"|"reservedMicroUsd"|"generationId">;

function identity(op: Attempt) {
  return [op.id,op.kind,op.profile,op.inputs,op.reservedMicroUsd,op.generationId];
}
export function usageEstimate(receipt: Receipt,tokens: number | null) {
  return tokens === null ? null : estimateMicroUsd(tokens,receipt.microUsdPerMillion);
}

/** Called only after the indexing command revalidates the current publisher and distribution policy. */
export async function classifyExpiredRetry(request: KnowledgeRequest,observed: Receipt,originalId: string,generationId: string,profile: string,inputs: string[]) {
  const retry = structuredClone(observed),hashes = [...inputs];
  const match = { id: fingerprint([originalId,"operator-retry"]),generationId,originalId,profile,kind: "document-embedding",issueDigest: retry.issueDigest };
  requireState(match.id === retry.id);
  try {
    await request.retrievalTransaction("retrieval-exhausted",async rows => {
      const receipt = await rows.one("retrieval_operations",{ ...match,state: "issued",revision: retry.revision });
      const generation = await rows.one("retrieval_generations",{ id: generationId,status: "building" });
      const now = request.clock.now().getTime();
      requireState(generation && receipt && now >= Date.parse(receipt.expiresAt) && same(receipt.inputs,hashes));
      await rows.replace("retrieval_operations",receipt.id,receipt.revision,{ ...receipt,state: "unknown",recoveredBy: request.actor.principalId,
        recoverySessionId: request.actor.sessionId,recoveredAt: new Date(now).toISOString() });
      await rows.replace("retrieval_generations",generation.id,generation.revision,{ ...generation,status: "failed",failure: "retry-exhausted" });
    });
  } catch (error) {
    if (!(error instanceof PersistenceError && error.code === "unknown_outcome")) throw error;
    const recorded = await request.runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,request.scope).one("retrieval_operations",{
      ...match,state: "unknown",recoveredBy: request.actor.principalId,recoverySessionId: request.actor.sessionId }));
    requireState(recorded && same(recorded.inputs,hashes));
  }
}

export async function beginRetrievalAttempt(request: KnowledgeRequest,command: Attempt,windowMs: number,original?: Receipt) {
  const op = structuredClone(command), previous = original && structuredClone(original);
  const issuer = request.actor, issued = request.clock.now().getTime();
  const expires = Math.min(issued+windowMs,request.deadline);
  requireState(Number.isSafeInteger(windowMs) && windowMs > 0 && expires > issued);
  const pricing = op.kind === "rerank" ? voyageV1 : Object.values(embeddingProfiles).find(p => p.version === op.profile);
  requireState(pricing && pricing.version === op.profile);
  const secret = issueSecret();
  const issuedAt = new Date(issued).toISOString(),expiresAt = new Date(expires).toISOString();
  const digest = fingerprint([secret,issuer,identity(op),issuedAt,expiresAt]);
  function owns(receipt: Receipt) {
    return receipt.principalId === issuer.principalId && receipt.sessionId === issuer.sessionId &&
      receipt.pricing === pricing!.pricing && receipt.microUsdPerMillion === pricing!.microUsdPerMillion && receipt.model === pricing!.model &&
      receipt.billingUnit === pricing!.billingUnit && receipt.issueDigest === digest && receipt.issuedAt === issuedAt && receipt.expiresAt === expiresAt && same(identity(op),identity(receipt));
  }
  try {
    await request.retrievalTransaction("retrieval-issue",async rows => {
      if (previous) {
        requireState(op.kind === "document-embedding" && op.generationId && op.id === fingerprint([previous.id,"operator-retry"]));
        const first = await rows.one("retrieval_operations",{ id: previous.id,generationId: op.generationId,kind: op.kind,revision: previous.revision,
          profile: op.profile,issuedAt: previous.issuedAt,expiresAt: previous.expiresAt,issueDigest: previous.issueDigest });
        requireState(first && first.originalId === null && same(first.inputs,op.inputs) && first.reservedMicroUsd === op.reservedMicroUsd &&
          first.pricing === pricing.pricing && first.model === pricing.model && first.billingUnit === pricing.billingUnit &&
          first.microUsdPerMillion === pricing.microUsdPerMillion && !first.recoveredBy &&
          (first.state === "unknown" || (first.state === "issued" && request.clock.now().getTime() >= Date.parse(first.expiresAt))));
        await rows.replace("retrieval_operations",first.id,first.revision,{ ...first,state: "unknown",recoveredBy: issuer.principalId,
          recoverySessionId: issuer.sessionId,recoveredAt: issuedAt });
      }
      if (op.generationId) {
        const g = await rows.one("retrieval_generations",{ id: op.generationId,status: previous ? { $in: ["building","failed"] } : "building",embedding: op.profile });
        requireState(g && g.reservedMicroUsd+op.reservedMicroUsd <= retrievalLimits.maxIndexMicroUsd);
        await rows.replace("retrieval_generations",g.id,g.revision,{ ...g,status: "building",failure: null,reservedMicroUsd: g.reservedMicroUsd+op.reservedMicroUsd });
      }
      await rows.insert("retrieval_operations",{ ...op,principalId: issuer.principalId,sessionId: issuer.sessionId,issueDigest: digest,
        issuedAt,expiresAt,originalId: previous?.id ?? null,recoveredBy: null,recoverySessionId: null,recoveredAt: null,
        pricing: pricing.pricing,microUsdPerMillion: pricing.microUsdPerMillion,model: pricing.model,billingUnit: pricing.billingUnit,
        tokens: null,estimatedMicroUsd: null,outputHash: null,state: "issued" });
    });
  } catch (e) {
    if (!(e instanceof PersistenceError && e.code === "unknown_outcome")) throw e;
    const receipt = await request.runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,request.scope).one("retrieval_operations",{ id: op.id }));
    requireState(receipt && owns(receipt) && receipt.state === "issued");
    await request.disclose();
  }

  // Only the caller that reserved this particular attempt receives the callback. It can
  // account for usage after revocation, but cannot install a vector or activate a generation.
  async function settle(tokens: number | null,success: boolean) {
    requireState(tokens === null || (Number.isSafeInteger(tokens) && tokens >= 0));
    const state = success && op.kind !== "document-embedding" ? "settled" : "unknown";
    try {
      await request.runtime.transaction("retrieval-account",async tx => {
        const rows = new KnowledgeRows(tx,request.scope);
        const receipt = await rows.one("retrieval_operations",{ id: op.id });
        requireState(receipt && owns(receipt));
        if (receipt.tokens !== null) {
          requireState(tokens === null || tokens === receipt.tokens);
          return;
        }
        if (receipt.state === "settled" || (receipt.state === state && tokens === null)) return;
        await rows.replace("retrieval_operations",op.id,receipt.revision,{ ...receipt,state,tokens,estimatedMicroUsd: usageEstimate(receipt,tokens) });
      });
    } catch (e) {
      if (!(e instanceof PersistenceError && e.code === "unknown_outcome")) throw e;
      const receipt = await request.runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,request.scope).one("retrieval_operations",{ id: op.id }));
      requireState(receipt && owns(receipt) && receipt.state !== "issued" && (tokens === null || receipt.tokens === tokens));
    }
  }
  return { owns,settle,expires };
}
