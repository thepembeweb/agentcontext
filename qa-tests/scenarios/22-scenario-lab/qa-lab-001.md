# QA-LAB-001 — Replace and reset a scenario generation, advance time and clear a fault

## Metadata

- Test ID: QA-LAB-001
- Feature: Scenario Lab
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Isolated runtime; use separate observer browser only in Simulated
- Estimated manual effort: 10 minutes
- Related specification: [Scenario Lab specification](../../../specs/03-mock-simulation.md)
- Related automated tests: [scenario-lab.spec.ts](../../../apps/web/tests/scenario-lab.spec.ts), [qa-scenario-control.spec.ts](../../../apps/web/tests/qa-scenario-control.spec.ts)

## Objective

Verify owner-only synthetic controls and session invalidation.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Select **Retrieval regression**; fault `model-refusal`, matching attempts `2`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As owner open **Demo environment**, record **Scenario library**, runtime and generation, select **Retrieval regression** and choose **Load scenario**; accept. | The generation is replaced and the UI returns to **Welcome back**. |
| 2 | Sign back in as owner, open Demo environment, select **Advance 5 minutes**, then set **Provider fault** to `model-refusal`, **Matching attempts** `2`, and choose **Activate fault**. | The operational clock advances five minutes and the fault appears with two matching attempts. |
| 3 | Choose **Clear model-refusal**. Choose **Reset demo** → **Confirm reset**. | The fault disappears after clear. Reset replaces the generation and returns the session to sign-in. |
| 4 | Sign in as Daniel and inspect navigation. | If **Demo environment** is visible, open it and confirm the owner-only access message. Scenario mutation controls are unavailable. |

With isolated QA startup, the owner can use **DEVUI → Scenarios → Load scenario → Confirm load**, then sign in normally. Use **Clock** for the advance and **Faults** for activation and clearing. Use **Scenarios → Reset current scenario → Confirm reset** to replace the operational generation. Before confirming, **Cancel** should preserve the current generation. As Daniel, open **DEVUI → Scenarios** and verify the organisation-owner explanation and unavailable controls.

## Negative verification

In Simulated, check an existing Daniel session in a second profile also requires sign-in after reset. In Mock use the same page for all actor changes.

## Evidence to capture

Capture mode, scenario, generation, operational time and fault status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Supported fault IDs and mode filters are in the canonical Scenario Lab contract.

## Execution status

Not run.
