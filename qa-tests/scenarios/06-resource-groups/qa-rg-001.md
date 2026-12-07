# QA-RG-001 — Group reviewed cross-connector resources without granting access

## Metadata

- Test ID: QA-RG-001
- Feature: Resource Groups
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Engineering Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: QA Confluence share from [QA-CON-004](../05-connectors/qa-con-004.md) and Engineering GitHub share from [QA-CON-002](../05-connectors/qa-con-002.md)
- Estimated manual effort: 12 minutes
- Related specification: [Resource Groups specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [connector-management.spec.ts](../../../apps/web/tests/connector-management.spec.ts)

## Objective

Create and edit a group of already-authorized exact resources and verify it cannot replace a share.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA Release Evidence`; one Engineering repository and one Confluence page or page-tree from the prep.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Maya use **Knowledge Sources** → **Resource Groups** → **New Resource Group**. Set **Group name** and check the two rows in **Eligible resources**. Choose **Save group**. | The group is active at revision 1 and lists each exact resource once. |
| 2 | Open the group, edit **Group description** and uncheck the Confluence row. Save the group again. | A new revision reflects only the remaining repository. |
| 3 | In **Knowledge Sources** expand **Choose from a Resource Group**, select QA Release Evidence, and use **Use this resource** on the repository. | The source setup receives one exact connector/resource selection. |
| 4 | As owner withdraw the Engineering repository share, then return as Maya and reopen the group/picker. | The group no longer makes the withdrawn resource usable. Stale selector state cannot restore access. |
| 5 | If testing retirement, return to **Resource Groups**, select the test group and choose **Archive group**. | The group is archived and no longer available in the ordinary active selection. |

## Negative verification

Confirm any duplicate display of the same visible repository does not yield duplicate saved exact bindings. In Agent mode, builder group selection similarly copies eligible Lambda bindings.

## Evidence to capture

Capture group revision, member names and stale/withdrawn outcome.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Group retirement, where offered, preserves historical identity. Group membership is independent of IAM grants.

## Execution status

Not run.
