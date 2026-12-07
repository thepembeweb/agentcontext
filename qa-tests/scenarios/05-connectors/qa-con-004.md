# QA-CON-004 — Share exact Confluence resources and distinguish synthetic Jira

## Metadata

- Test ID: QA-CON-004
- Feature: Connectors
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Engineering Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Managed Engineering Knowledge; use [QA-HITL-001](../14-human-approvals/qa-hitl-001.md) for a native Jira Project Task
- Estimated manual effort: 12 minutes
- Related specification: [Connectors specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [index.test.ts](../../../packages/demo-runtime/src/index.test.ts)

## Objective

Exercise exact synthetic Atlassian selection without contacting Atlassian.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA Confluence scope`, synthetic account label `Simulated`; enable one page or page-tree row displayed in the fixture.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | In **Organisation** → **Organisation connectors**, select Confluence in **Organisation connector provider**, fill the connector name/account label and choose **Create organisation connector**. | The card shows Confluence and its synthetic inventory. |
| 2 | Use **Share workspace** to select Engineering. Select one available page or page-tree row and **Save connector share**. | The exact selected resource is shared. Record its kind and identifier from the inventory. |
| 3 | As Maya open Engineering → **Knowledge Sources** and select the Managed connector for a Confluence source. | Available selection is bounded to the reviewed share. Record whether the UI presents individual page or page-tree scope for the row you enrolled. |

## Negative verification

Try setting another workspace in the owner card without saving a share. Verify no operational picker in that workspace gains the resource.

## Evidence to capture

Capture synthetic connector name, shared kind and workspace.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Individual page/descendant access is also covered at the service layer. External OAuth registration, protected activation/refresh and customer data are gated.

## Execution status

Not run.
