# QA-AUTH-001 — Sign in as owner, reject a wrong password and sign out

## Metadata

- Test ID: QA-AUTH-001
- Feature: Authentication
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: None ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Existing Olivia or isolated bootstrap owner
- Estimated manual effort: 5 minutes
- Related specification: [Authentication specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [bootstrap.test.ts](../../../apps/api/src/bootstrap.test.ts)

## Objective

Verify owner authentication and session termination using the application.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the owner email and valid fixture credential from Personas. For the rejected attempt enter `qa-intentionally-wrong`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | At **Welcome back**, enter the owner email with the intentionally wrong password and select **Sign in**. | Authentication fails and no workspace or account content is shown. |
| 2 | Replace it with the valid owner password and select **Sign in**. | The signed-in menu shows the owner display name. **Users** and **Demo environment** are available. |
| 3 | Open that menu and select **Sign out**. Return to the application URL. | **Welcome back** is shown. Owner controls and previous content are absent. |

## Negative verification

Use only one deliberately invalid attempt so throttling does not confuse the valid control.

## Evidence to capture

Record mode and owner display name; omit all credential fields.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Mock page reload initializes a fresh application. To verify sign-out in mock, observe Welcome back before reloading.

## Execution status

Not run.
