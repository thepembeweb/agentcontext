# QA-KR-001 — Refine ingested material and publish after independent document review

## Metadata

- Test ID: QA-KR-001
- Feature: Knowledge Refinery
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER → P-KNOWLEDGE-EDITOR → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Complete [QA-KW-003](../07-knowledge-workspace/qa-kw-003.md) through ingestion, without cleanup. If Sam cannot access the source/job, confirm he has the standard editor membership
- Estimated manual effort: 18 minutes
- Related specification: [Knowledge Refinery specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Turn reviewed synthetic evidence into a searchable document while preserving provenance.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Session `QA checkout refinement`, slug `qa-checkout-refinement`; answer with the synthetic text below.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Sam open **Knowledge Refinery**, select the completed **Ingestion job**, enter **Session title** and **Create refinement session**. | A clarification appears and the completed source job is linked. |
| 2 | Answer the asynchrony clarification with `To decouple intake and allow independent scaling.` Choose **Save answer**. Answer the duplicate-delivery clarification with `The team investigates duplicates and failures.` | Answers persist. **Generate draft** becomes available when clarifications are complete. |
| 3 | Expand a **Review claim** entry, select `supported`, provide rationale `Reviewed against the synthetic source` and select its evidence, then **Save assessment**. Use **Generate draft**, review **Draft Markdown** and **Submit for review**. | The draft identifies evidence and the session enters `in-review`. |
| 4 | Select **Checkout Architecture** under **Target collection**, enter **Document slug**, and use **Create document from reviewed draft**. In **Collections** open the new draft and **Submit current revision for review**. | A separate document revision awaits publication review. |
| 5 | Switch to Maya. In **Collections** open the pending review, choose **Approve revision** and then **Publish revision**. Search using a distinctive sentence from the draft. | The revision becomes searchable with a concrete citation, and provenance points to the originating source. |

## Negative verification

Before Maya approves, verify Sam's pending draft is absent from Search. For the rejection variant enter a review comment and use **Request changes** as reviewer. Verify the revision awaiting changes stays outside search.

## Evidence to capture

Capture job, session, revision and citation IDs.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Refinery drafts and publication approvals are separate transitions. Advanced GraphRAG, ontology and automated review are Phase 2.

## Execution status

Not run.
