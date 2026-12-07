# QA-WS-002 — Assess an empty workspace mode change and archive it

## Metadata

- Test ID: QA-WS-002
- Feature: Workspaces
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: QA Notes from QA-WS-001 ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: New organisation (`new-organisation`)
- Required fixture: Create QA Notes using [QA-WS-001](qa-ws-001.md) without a connector or source
- Estimated manual effort: 8 minutes
- Related specification: [Workspaces specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [connector-management.spec.ts](../../../apps/web/tests/connector-management.spec.ts)

## Objective

Exercise a safe workspace mode lifecycle and an archive boundary.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Change QA Notes from `independent` to `managed`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Select QA Notes and open **Workspace settings**. Change **Connector access mode**, then choose **Save workspace**. | The mode updates for an empty workspace, or the UI requires reviewed migration if connector-bound dependencies were added. Refresh to inspect the effective mode. |
| 2 | Choose **Archive workspace** and accept the confirmation. | The workspace is archived and editable operations are disabled. |
| 3 | Open **Workspaces** and inspect the QA Notes row if visible, or the top-bar selector. | Archived metadata stays scoped. Archived operational mutation is unavailable. |

## Negative verification

If a migration review is offered, stop this empty-state case and check the fixture for unexpected connector-bound work. Use the documented assessment workflow for populated workspaces.

## Evidence to capture

Capture mode before/after and archived status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Populated migration requires assessment, reviewed mappings and apply. See the related browser regression.

## Execution status

Not run.
