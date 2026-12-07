# QA-USR-003 — Change workspace role and protect the final workspace owner

## Metadata

- Test ID: QA-USR-003
- Feature: User management
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER → P-AGENT-EDITOR ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Daniel is the sole active Platform workspace owner; Alex is editor
- Estimated manual effort: 8 minutes
- Related specification: [User management specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [owner.iam.integration.ts](../../../apps/api/test/owner.iam.integration.ts)

## Objective

Verify explicit member role changes, removal guard and affected access.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Alex: `editor` → `viewer`; Daniel: attempted `owner` → `viewer`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel open **Memberships** for Platform. Set **Role for Alex** to `viewer` and accept the confirmation. | Alex's membership row changes to viewer. |
| 2 | Set **Role for Daniel** to `viewer` and accept the confirmation. | An error is shown and Daniel remains owner. |
| 3 | Switch to Alex. Open Platform and check workspace settings and membership navigation. | Alex can access viewer resources; membership and settings mutations are unavailable. |

## Negative verification

Attempt to remove Daniel only in the isolated fixture. The last active owner cannot be removed.

## Evidence to capture

Capture Alex's updated role and the guard message.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses synthetic data in the selected fixture. See the runtime guide for persistence and authority boundaries.

## Execution status

Not run.
