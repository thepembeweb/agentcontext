# QA-AUTH-002 — Enforce temporary password and suspended account boundaries

## Metadata

- Test ID: QA-AUTH-002
- Feature: Authentication
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-TEMPORARY → P-SUSPENDED ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Temporary-password login (`temporary-password`), then Suspended account (`suspended-account`)
- Required fixture: Temporary User is invited; Suspended User is suspended
- Estimated manual effort: 9 minutes
- Related specification: [Authentication specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [index.test.ts](../../../packages/demo-runtime/src/index.test.ts)

## Objective

Verify invited and suspended identities receive different access outcomes.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use public fixture credentials and choose a new synthetic password with at least 12 characters.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Load **Temporary-password login** as owner. Sign in as Temporary User. | **Change your temporary password** appears with **Current password** and **New password**. No workspace content is available. |
| 2 | Fill both fields and select **Change password**; select Platform in **Workspace**. | The session opens as Temporary User with the viewer membership. |
| 3 | Sign out; try the original password once, then sign in with the new one. | Only the new credential authenticates. |
| 4 | Switch back to the owner, load **Suspended account**, then try Suspended User's fixture login. | Sign-in is denied and the signed-out shell remains visible. |

## Negative verification

Do not capture the password prompt or temporary credential values. Verify the temporary account cannot reach the workspace before change.

## Evidence to capture

Capture headings, persona IDs and access outcome.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses synthetic data in the selected fixture. See the runtime guide for persistence and authority boundaries.

## Execution status

Not run.
