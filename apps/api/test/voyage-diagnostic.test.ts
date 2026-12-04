import { describe,expect,it,vi } from "vitest";
import { voyageV1 } from "@agentcontext/domain";
import { journalFixture } from "./live-retrieval-journal";
import { runVoyageDiagnostic } from "./voyage-diagnostic";

const secret = "secret-key-canary-4d7c";
const rawError = "raw-provider-error-canary-d17c";
const replyHeaders = { "x-request-id": secret };
const validVoyage = { model: voyageV1.model,data: [{ index: 0,relevance_score: 0.75 }],usage: { total_tokens: 9 } };
const reply = (body: unknown) => vi.fn<typeof fetch>(async () => Response.json(body));

describe("standalone Voyage diagnostic",() => {
  const head = "a".repeat(40);
  const approval = { M67_VOYAGE_DIAGNOSTIC: "approved",M67_VOYAGE_APPROVED_SHA: head,
    M67_MAX_REQUESTS: "1",M67_MAX_MICRO_USD: "1",VOYAGE_API_KEY: secret };
  it("refuses missing approval, a different SHA, additional requests or an insufficient ceiling",async () => {
    const dispatch = reply(validVoyage);
    for (const override of [{ M67_VOYAGE_DIAGNOSTIC: "" },{ M67_VOYAGE_APPROVED_SHA: "other" },
      { M67_MAX_REQUESTS: "2" },{ M67_MAX_MICRO_USD: "0" }]) {
      expect(await runVoyageDiagnostic({ ...approval,...override },head,dispatch)).toMatchObject({ outcome: "refused",requests: 0 });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("records reported usage against the approved ceiling in a single request",async () => {
    const dispatch = reply(validVoyage);
    expect(await runVoyageDiagnostic(approval,head,dispatch)).toMatchObject({ outcome: "passed",requests: 1,endpoint: "https://ai.mongodb.com/v1/rerank",
      tokenCeiling: 49,reservedMicroUsd: 1,processedTokens: 9,estimatedMicroUsd: 1,httpStatus: 200,requestIdSha256: null });
    expect(dispatch).toHaveBeenCalledOnce();
    const [url,init] = dispatch.mock.calls[0]!;
    expect(url).toBe("https://ai.mongodb.com/v1/rerank");
    expect(init).toMatchObject({ method: "POST",redirect: "error",headers: { Authorization: "Bearer "+secret } });
    expect(JSON.parse(String(init?.body))).toEqual({ model: voyageV1.model,query: journalFixture.query,
      documents: [journalFixture.markdown],top_k: 1,return_documents: false,truncation: false });
  });
  it("keeps unknown usage and cost after a rate-limited request without a retry",async () => {
    const dispatch = vi.fn<typeof fetch>(async () => new Response(rawError,{ status: 429,headers: replyHeaders }));
    const receipt = await runVoyageDiagnostic(approval,head,dispatch);
    expect(receipt).toMatchObject({ outcome: "failed",requests: 1,reservedMicroUsd: 1,processedTokens: null,estimatedMicroUsd: null,
      diagnostic: { classification: "rate_limited",httpStatus: 429 } });
    expect(JSON.stringify(receipt)).not.toContain(secret);
    expect(dispatch).toHaveBeenCalledOnce();
  });
  it("retains missing usage as unknown after a valid response",async () => {
    const dispatch = reply({ model: voyageV1.model,data: validVoyage.data });
    expect(await runVoyageDiagnostic(approval,head,dispatch)).toMatchObject({ outcome: "usage_unknown",requests: 1,
      reservedMicroUsd: 1,processedTokens: null,estimatedMicroUsd: null,httpStatus: 200 });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("retains reported usage as evidence when candidate validation fails",async () => {
    const dispatch = reply({ ...validVoyage,data: [{ index: 1,relevance_score: 0.75 }] });
    expect(await runVoyageDiagnostic(approval,head,dispatch)).toMatchObject({ outcome: "failed",requests: 1,
      estimatedMicroUsd: null,diagnostic: { classification: "invalid_candidate_mapping",providerReportedTokens: 9 } });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
