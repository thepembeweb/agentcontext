# QA-SCOUT-001 — Observe a scheduled checkout Scout anomaly and its investigation

## Metadata

- Test ID: QA-SCOUT-001
- Feature: Scouts
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER and P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Scheduled checkout anomaly (`scout-anomaly`)
- Required fixture: Seeded Lambda Scout monitoring schedule, fixed operational time
- Estimated manual effort: 12 minutes
- Related specification: [Scouts specification](../../../specs/04-agent-framework.md)
- Related automated tests: [scenario-lab.spec.ts](../../../apps/web/tests/scenario-lab.spec.ts)

## Objective

Drive one native scheduled observation to the anomaly, episode and investigation evidence.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Advance operational time by 15 minutes from the scenario's initial UTC time.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel open **Scouts**, choose the seeded **Monitoring schedule** and inspect the rule, resource and next occurrence. | The schedule refers to checkout and has a versioned monitoring rule. |
| 2 | As owner open **Demo environment** and select **Advance 15 minutes**. Return as Daniel to the same monitoring schedule. | A reading appears. **Open episode** shows the threshold match and associated investigation. |
| 3 | Choose **Inspect execution** from monitoring evidence and inspect **Lambda measurement evidence**. Return to **Scouts** and open the available report. | The execution identifies the exact Lambda scope and the report derives from the same observation. |

In isolated QA, the owner can prepare the named scenario with **DEVUI → Scenarios**, sign in normally, then use **DEVUI → Clock → Advance 15 minutes**. Use **Users → Switch to Daniel** before opening **Scouts** to check the actual observation.

## Negative verification

For recovery use the scenario's `metrics-unavailable` fault before the first advance, verify the failed observation, then clear and advance again. Check only supported report/delivery destinations.

## Evidence to capture

Capture trigger, reading, episode and execution IDs and UTC time.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Native anomaly scheduling requires Simulated. Durable background external authority remains gated.

## Execution status

Not run.
