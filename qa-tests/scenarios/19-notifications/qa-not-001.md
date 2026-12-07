# QA-NOT-001 — Find, open and mark an authorized task notification read

## Metadata

- Test ID: QA-NOT-001
- Feature: Notifications
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER → P-VIEWER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda task conversation (`lambda-task-conversation`)
- Required fixture: A matched notification or recurring report delivered by [QA-TASK-002](../18-tasks/qa-task-002.md) in this generation
- Estimated manual effort: 8 minutes
- Related specification: [Notifications specification](../../../specs/15-agent-tasks-notifications.md)
- Related automated tests: [task-management.spec.ts](../../../apps/web/tests/task-management.spec.ts)

## Objective

Verify current notification scope, read state and linked evidence.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the exact source task ID and notification produced by the fixture.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel select Platform and open the top-bar **Notifications** control. Set **Read state** to **Unread** and select the task under **Source task**. | The delivered notification is listed as unread. Its title opens **Notification details**. |
| 2 | Follow **Inspect task run** and **Inspect execution**, returning to the notification each time. | Links resolve to the authorized task occurrence and protected execution. |
| 3 | Choose **Mark read**. Open **Back to Notifications** and apply **Read state** → **Read**. | The entry reads **Read** and no longer appears under **Unread**. |
| 4 | Open the same notification URL as Jordan in a separate browser profile, or use normal sign-out/sign-in. | Private delivery content is withheld and no evidence can be opened from the other actor's route. |

## Negative verification

For a duplicated trigger or unmatched condition, compare run history and verify that it adds no second delivered notification.

## Evidence to capture

Capture notification/task/run IDs and read/delivery status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Private conversation delivery has its own destination links; actual external delivery is unavailable in this fixture.

## Execution status

Not run.
