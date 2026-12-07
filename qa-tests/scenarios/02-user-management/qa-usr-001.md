# QA-USR-001 — Invite a new user and add the existing account to another workspace

## Metadata

- Test ID: QA-USR-001
- Feature: User management
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER → invited account → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents and Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Owner of each workspace can use Memberships. Synthetic email is unused
- Estimated manual effort: 13 minutes
- Related specification: [User management specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [index.test.ts](../../../packages/demo-runtime/src/index.test.ts)

## Objective

Create one organisation account with two different explicit workspace memberships.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`qa-member@example.test`, `viewer` in Platform and `editor` in Checkout. Choose a temporary-password replacement in the UI.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel select Platform, open **Memberships** → **Invite member**. Fill **Email**, choose `viewer` under **Workspace role**, then **Add member**. | The invited member appears and a one-time temporary password is displayed. Record it privately just long enough to sign in. |
| 2 | Sign out and sign in as the invitee with that credential. Complete **Change password**. | Only Platform is selectable for the new user. |
| 3 | Switch to Maya. Select Checkout, reopen **Memberships** → **Invite member** and add the same email as `editor`. | Checkout shows the existing account as editor without issuing another password. |
| 4 | Switch back to the invited user and use the current password. Inspect **Workspace** and **Users** if visible. | Both workspaces can be selected, with their own permissions. Organisation user administration remains inaccessible. |

## Negative verification

Try an additional invite for the same email in Checkout and confirm it does not create a duplicate membership.

## Evidence to capture

Capture synthetic account ID if available, workspace names and each role. Exclude the temporary password.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

If independent browser sessions are unavailable in mock, switch in the same page.

## Execution status

Not run.
