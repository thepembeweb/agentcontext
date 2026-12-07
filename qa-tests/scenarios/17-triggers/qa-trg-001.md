# QA-TRG-001 — Create, pause and resume an authenticated synthetic webhook trigger

## Metadata

- Test ID: QA-TRG-001
- Feature: Triggers
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda task conversation (`lambda-task-conversation`)
- Required fixture: Grant current background consent for exact checkout Lambda capability and Lambda investigator profile using the controls below
- Estimated manual effort: 14 minutes
- Related specification: [Triggers specification](../../../specs/04-agent-framework.md)
- Related automated tests: [triggers.spec.ts](../../../apps/web/tests/triggers.spec.ts)

## Objective

Verify a consent-bound webhook runs once for one event ID.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Question `What is the configuration of checkout?`, webhook event ID `qa-checkout-event-1`, UTC consent expiry after the fixture clock.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | In **AWS connectors** open **Synthetic checkout AWS** and expand **Connector access and background consent** → **Grant Lambda background consent**. Choose **Lambda Insights** in **Background profile** (profile `agent-lambda-investigator`), enter `user-daniel` under **Executing principal ID** and `0` under **Executing principal’s private selection revision**. Select each checkout target required by the profile under **Exact Lambda resource and capability** and use **Consent expires at (UTC)** with a value after the operational time. Save each grant with **Grant exact background consent**. | A usable exact **Background binding** appears in **Triggers**. Before granting, creation indicates consent is required. |
| 2 | Open **Triggers**, select that **Background binding**, fill **Investigation question**, select `webhook` under **Schedule**, then choose **Create trigger**. | The active **Authenticated webhook** trigger appears. |
| 3 | Open the trigger and use **Pause** then **Resume**. Fill **Simulated event ID** and choose **Submit webhook event** twice with the same ID. | One visible execution is created for the same admitted event. The duplicate produces no additional execution. |
| 4 | Choose **View execution** on the trigger history. | Trace Explorer opens the protected execution associated with the event. |

## Negative verification

An incomplete schedule or missing consent must not admit a trigger. Use the isolated post-test pause or reset to prevent further work.

## Evidence to capture

Capture trigger ID, event ID and run ID. Keep webhook secrets or tokens out of evidence.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The fixture event is submitted through the authenticated web UI. Use task and Scout cases for periodic and one-time clock-driven schedules.

## Execution status

Not run.
