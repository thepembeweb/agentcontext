# QA-EVAL-001 — Create a golden agent dataset and compare recorded execution evaluations

## Metadata

- Test ID: QA-EVAL-001
- Feature: Agent evaluations
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: Complete QA-AB-001 and run the same published assistant twice with the same query
- Estimated manual effort: 18 minutes
- Related specification: [Agent evaluations specification](../../../specs/06-governance.md)
- Related automated tests: [agent-evals.spec.ts](../../../apps/web/tests/agent-evals.spec.ts)

## Objective

Evaluate recorded native evidence against a named immutable reviewer-authored case.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Dataset `QA Checkout ownership`, case `Order processing`, expected answer `Order Worker handles checkout order processing.`

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Agent Evals** → **Golden datasets** → **Create dataset**. Set **Dataset name**, **Case name**, select a recorded **Input-anchor execution** and choose `reviewer-authored` for **Golden answer origin**. Fill **Golden answer**. | The case is scoped to the chosen execution. |
| 2 | Search **Search pinned knowledge scopes** for `checkout order processing` via **Search published sources**, choose the referenced source and save with **Save immutable version**. Create a new version with a changed description if comparing version behavior. | The versioned dataset identifies its case and approved source. |
| 3 | Choose **Evaluate execution**, select a **Terminal execution**, **Evaluation dataset**, **Dataset version** and **Evaluation case**, then **Evaluate recorded execution**. Evaluate both matching runs with v1. | Each evaluation references the exact run and immutable case version. |
| 4 | Open **Results and comparison**, select the **Candidate evaluation** and **Baseline evaluation**, and inspect the overall result and actual assertion measurements. | Comparison presents recorded metrics and evidence; absent measurements are distinguished from zero. |

## Negative verification

Attempt to save an incomplete case without its anchor or required source and confirm validation blocks it.

## Evidence to capture

Capture run IDs, dataset version, outcome and observed assertion values.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses native recorded synthetic runs; retrieval strategy evaluation is QA-RAG-002.

## Execution status

Not run.
