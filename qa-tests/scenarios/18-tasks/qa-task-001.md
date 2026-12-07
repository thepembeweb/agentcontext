# QA-TASK-001 — Confirm a conversational scheduled task and inspect its run

## Metadata

- Test ID: QA-TASK-001
- Feature: Tasks
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER and P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda task conversation (`lambda-task-conversation`)
- Required fixture: Lambda investigator background consent for checkout from [QA-TRG-001](../17-triggers/qa-trg-001.md), before creating its webhook
- Estimated manual effort: 13 minutes
- Related specification: [Tasks specification](../../../specs/15-agent-tasks-notifications.md)
- Related automated tests: [conversational-tasks.spec.ts](../../../apps/web/tests/conversational-tasks.spec.ts)

## Objective

Verify an explicit confirmation creates a schedule and the synthetic clock dispatches it.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Prompt `Review checkout configuration every 15 minutes.` Fixed operational time in the task scenario.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel open **My Agents**, select Lambda Investigator and send the prompt using **Question** and **Send question**. | A task proposal is shown. It has no scheduled runs before confirmation. |
| 2 | In the proposal, choose **Review task configuration**, check the schedule, exact binding, investigation and delivery, then choose **Confirm and activate**. | An active task version and its next due time appear in **Tasks**. |
| 3 | As owner, use **Demo environment** → **Advance 15 minutes** (or enough to reach the displayed next due time). Return as Daniel, open **Tasks**, expand the task and inspect the most recent run. | One due occurrence has recorded run history and linked execution/delivery evidence. |
| 4 | Use **Pause** or **Cancel task** from the task's supported action controls. | Further scheduled dispatch is paused or cancelled. |

## Negative verification

Ask `Check checkout configuration regularly.` in a fresh run. An incomplete recurrence requires clarification instead of silently activating.

## Evidence to capture

Capture task/version/run identifiers, due time, terminal state and delivery status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Synthetic background consent is limited to one current fixture. Durable background execution is a separate acceptance gate.

## Execution status

Not run.
