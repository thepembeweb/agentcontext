# QA-RAG-002 — Recover the seeded retrieval evaluation after degradation

## Metadata

- Test ID: QA-RAG-002
- Feature: Retrieval
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Retrieval regression (`retrieval-regression`)
- Required fixture: Seeded Checkout order processing retrieval dataset and persistent `retrieval-degradation` fault
- Estimated manual effort: 10 minutes
- Related specification: [Retrieval specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [scenario-lab.spec.ts](../../../apps/web/tests/scenario-lab.spec.ts)

## Objective

Observe actual measured degradation and recovery with the same retrieval configuration.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Dataset **Checkout order processing**, select the same displayed dataset version in both runs; strategy `lexical`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Maya open Checkout → **Knowledge Evaluations**, select the dataset under **Dataset**, select **Inspect/run version**, choose `lexical` and **Run evaluation**. | The seeded case has no retrieved references while the fault empties the index view. Record the actual metrics. |
| 2 | Switch to the owner, open **Demo environment**, and choose **Clear retrieval-degradation**. Return as Maya without a scenario reset. | The active fault clears and the same dataset remains available. |
| 3 | Repeat **Run evaluation** on the same version/top K. Optionally choose **Compare all strategies**. | Authorized references return. The recorded results support comparison without substituting expected numerical scores. |

## Negative verification

Keep dataset version, strategy and top K unchanged between the two core runs.

## Evidence to capture

Capture both run IDs, retrieved reference counts and measured results.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Use the manifest for expected direction and actual UI values for metrics.

## Execution status

Not run.
