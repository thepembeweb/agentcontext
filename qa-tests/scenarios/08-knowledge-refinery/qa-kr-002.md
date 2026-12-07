# QA-KR-002 — Keep the prior searchable revision during indexing failure and retry

## Metadata

- Test ID: QA-KR-002
- Feature: Knowledge Refinery
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Indexing failure and retry (`indexing-failure`)
- Required fixture: Fresh scenario with one default `indexing-failure`, then two reviewed revisions in Checkout
- Estimated manual effort: 15 minutes
- Related specification: [Knowledge Refinery specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [failure.knowledge.integration.ts](../../../apps/api/test/failure.knowledge.integration.ts)

## Objective

Verify current search stays on the last successful index until retry succeeds.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use `qa-index-first` and `qa-index-second` as distinguishable markers in successive Markdown revisions.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | In Checkout **Collections**, publish a first reviewed revision with `qa-index-first` using **Submit current revision for review**, **Approve revision** and **Publish revision**. Search for the marker. | The first revision is searchable. The default fault skips the initial index attempt. |
| 2 | Edit **Markdown** in the same document with `qa-index-second`, use **Save draft**, submit and publish the replacement. Inspect the review/publication status and search again. | The replacement shows failed indexing. Search remains bound to the previous successfully indexed revision. |
| 3 | Choose **Retry indexing** for the replacement after the one-shot fault is consumed. Search for the replacement marker and open its exact citation. | The new revision is searchable and the citation points to its revision ID. |

## Negative verification

Search for the replacement marker before retry. The failed replacement is not a current result.

## Evidence to capture

Capture failed and recovered publication states and both revision IDs.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Checkout's seeded Independent review policy permits owner self-approval in this scenario.

## Execution status

Not run.
