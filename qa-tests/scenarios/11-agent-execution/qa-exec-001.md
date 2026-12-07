# QA-EXEC-001 — Run a native Lambda investigation and inspect chart and trace evidence

## Metadata

- Test ID: QA-EXEC-001
- Feature: Agent execution
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda Insights investigation (`lambda-investigation`)
- Required fixture: Published Lambda Investigator and the scoped synthetic checkout function
- Estimated manual effort: 10 minutes
- Related specification: [Agent execution specification](../../../specs/13-agent-runtime-execution-infrastructure.md)
- Related automated tests: [m3-integration.spec.ts](../../../apps/web/tests/m3-integration.spec.ts)

## Objective

Verify synthetic compiled execution using current scoped credentials and inspect its evidence.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Checkout function in eu-west-1. Question `Why has checkout Lambda duration increased?`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **My Agents**, select **Lambda Investigator** under **Agent profile**, and open **Investigation scope and UTC windows**. Select checkout under **Function**. Keep the fixture windows unless testing window validation. | **Ready to execute** appears with an authorized resource. |
| 2 | Enter the question and choose **Send question**. Observe the progress state and terminal result. | A native Lambda Insights investigation appears with bounded metric/chart evidence. |
| 3 | Open **Executions**, select the completed run and **Open execution in Trace Explorer**. Inspect tool and model observations and the associated result. | Trace records belong to the same execution and show the admitted exact function and completed observations. |

## Negative verification

Change to Cloud Operations Agents and confirm the Platform execution result does not stay visible.

## Evidence to capture

Capture run/profile version IDs, UTC windows, chart and observation status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Mock can replay a result with the replay label, while this native evidence procedure requires Simulated.

## Execution status

Not run.
