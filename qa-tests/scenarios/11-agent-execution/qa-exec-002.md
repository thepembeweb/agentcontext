# QA-EXEC-002 — Recover a checkout investigation from a metrics outage

## Metadata

- Test ID: QA-EXEC-002
- Feature: Agent execution
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Checkout metrics outage (`connector-outage`)
- Required fixture: Persistent `metrics-unavailable` before first run
- Estimated manual effort: 12 minutes
- Related specification: [Agent execution specification](../../../specs/13-agent-runtime-execution-infrastructure.md)
- Related automated tests: [scenario-lab.spec.ts](../../../apps/web/tests/scenario-lab.spec.ts)

## Objective

Show degraded current execution evidence and successful fresh recovery after fault clear.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the exact checkout function and question from [QA-EXEC-001](qa-exec-001.md).

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel start the checkout investigation in **My Agents** and open the run from **Executions** in **Trace Explorer**. | The original metric attempt retains its synthetic error; the result never presents missing measurements as valid. |
| 2 | As owner open **Demo environment** and choose **Clear metrics-unavailable**. | The fault is removed in the same generation. |
| 3 | Return as Daniel and start a fresh investigation with the same inputs. | The new run records successful metric evidence; the original failed observation remains in its own history. |

In isolated QA, the owner can use **DEVUI → Faults → Clear metrics-unavailable** in step 2. Keep the same generation and use **Users → Switch to Daniel** for the fresh run.

## Negative verification

A new attempt gets a distinct execution ID. For a running case where **Request cancellation** is visible, cancel and verify a cancelled terminal instead of waiting for success.

## Evidence to capture

Capture both run IDs and tool outcomes.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This manual recovery is a fresh run. Durable restart/checkpoint recovery and execution-budget edge cases have separate suites.

## Execution status

Not run.
