# QA-TASK-002 — Create and run a conditional task that delivers to the in-app collection

## Metadata

- Test ID: QA-TASK-002
- Feature: Tasks
- Priority: P1
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda task conversation (`lambda-task-conversation`)
- Required fixture: Grant checkout Lambda Investigator background consent, especially metrics, from [QA-TRG-001](../17-triggers/qa-trg-001.md)
- Estimated manual effort: 13 minutes
- Related specification: [Tasks specification](../../../specs/15-agent-tasks-notifications.md)
- Related automated tests: [task-management.spec.ts](../../../apps/web/tests/task-management.spec.ts)

## Objective

Prepare an in-app notification through a matched synthetic task outcome.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Task name `QA Checkout duration`; checkout · eu-west-1; question `What is the checkout Lambda duration?`; investigation procedure `Inspect the selected checkout Lambda and report the relevant observations.`

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Tasks** → **Create task**. Select Lambda Investigator in **Eligible agent**, checkout in **Lambda resource and region**, enter **Task name**, **Investigation question**, and **Investigation procedure**. Set **Schedule** to interval and **Interval** to `15` minutes. | The form shows an eligible exact checkout binding and explicit interval. |
| 2 | In **Condition**, select the all-predicates option. For **Predicate 1** use duration with operator `lte` and **Threshold (ms)** `60000`. For **Predicate 2** choose `lambda.errorRate`, `lte`, and **Threshold (%)** `2`. Set **Notification policy** to on match, enter `30` in **Cooldown (minutes)**, select **Use notification collection**, choose **Review task configuration**, then **Confirm and activate**. | The displayed plan has both predicates and in-app delivery. The first active version is visible. |
| 3 | Choose **Run now**. Inspect the result, then **Pause**. Use **Open task editor** and select **Edit condition, notification and stop rule**. Change the first predicate to `gte` `0` ms. Review and **Publish replacement version**, then **Resume**. Dismiss the editor and choose **Run now** on the new version. | The initial fixture demonstrates the no-match control. The updated admissible condition is evaluated against the actual checkout evidence. Continue to QA-NOT-001 after a delivered match. If the condition has no supporting fixture data, use the recurring delivery control below. |

## Negative verification

A nonmatching, unsupported or unavailable metric must not fabricate a delivered notification. Record the observed condition and available readings before changing thresholds.

## Evidence to capture

Capture task/run ID, condition outcome and delivery state.

For a deterministic inbox control, create a new task using the same resource and 15-minute interval. Set **Condition** to no condition, question `What is the configuration of checkout?`, and **Notification policy** to recurring report. Use **Use notification collection**, **Review task configuration** and **Confirm and activate**. As owner advance 15 minutes in **Demo environment**, then return to Daniel. **Notifications** shows **The scheduled Lambda report is ready.**

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Notification delivery time and configurable windows depend on the synthetic run. Record the observed outcome before proceeding to QA-NOT-001.

## Execution status

Not run.
