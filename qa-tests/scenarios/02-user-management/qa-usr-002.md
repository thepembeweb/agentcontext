# QA-USR-002 — Rename an account, revoke its session and reset credentials

## Metadata

- Test ID: QA-USR-002
- Feature: User management
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER and P-AGENT-EDITOR ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Use separate browser profiles for the owner and Alex against the same isolated API
- Estimated manual effort: 14 minutes
- Related specification: [User management specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [durable.iam.integration.ts](../../../apps/api/test/durable.iam.integration.ts)

## Objective

Verify organisation administrative actions and the credential reset boundary.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Change Alex's display name to `Alex QA`. Use disposable credentials only.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open Alex's **Profile** in the second browser. In the owner browser open **Users**, use **Search users**, and use Alex's **Edit profile** → **Save profile**. | The owner table shows Alex QA. Alex sees the new name on refresh. |
| 2 | Choose **Revoke sessions** for Alex QA and accept the confirmation. Reload Alex's browser. | The old session returns to **Welcome back**. Alex can still start a new session using the unchanged password. |
| 3 | Sign in as Alex again. As owner use **Reset credentials** and accept. Reload Alex's browser and sign in with the temporary credential. | The old session is invalid. The temporary credential requires **Change password** before access. |
| 4 | Sign back in after changing the password and try to manage **Users** from Alex's workspace. | The member has no organisation user administration. |

## Negative verification

Try the pre-reset password after the reset. It must fail. In the owner browser try switching the only usable owner's organisation role to member, and verify the operation is rejected.

## Evidence to capture

Capture account/status transitions and approved audit metadata without any password values.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Reset responses display a temporary password only once. If the test owner itself was edited, use a new isolated identity file for the next run.

## Execution status

Not run.
