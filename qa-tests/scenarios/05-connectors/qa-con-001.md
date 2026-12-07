# QA-CON-001 — Verify a synthetic Managed AWS connector and share only checkout

## Metadata

- Test ID: QA-CON-001
- Feature: Connectors
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda Insights investigation (`lambda-investigation`)
- Required fixture: Managed synthetic AWS setup and fresh account label
- Estimated manual effort: 12 minutes
- Related specification: [Connectors specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [m3-integration.spec.ts](../../../apps/web/tests/m3-integration.spec.ts)

## Objective

Verify exact resource sharing and discovery from the owning workspace.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Connector name `QA checkout AWS`, synthetic account `000000000001`, `checkout · eu-west-1`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As owner open **AWS connectors** and choose **Managed setup** if another tab is active. Enter **Connector name** and **Synthetic account ID**, enable `eu-west-1` if needed, then **Create synthetic connector** and **Verify connector**. | The connector is connected and **Regional capability probes** displays the synthetic verified capabilities. |
| 2 | Select Platform in **Agent Workspace**, check checkout capabilities in the `checkout · eu-west-1` group, then **Review share** → **Save AWS share**. | The share becomes active for that workspace and selected function. |
| 3 | Switch to Daniel, open **Agent Catalog** → **Configure Lambda Insights** and choose the new connector in **Eligible connector**. | Only the shared exact function appears in **AWS resource bindings**. |

## Negative verification

Switch to Cloud Operations Agents without enrolling it. Verify the new connector is unavailable there even for Daniel.

## Evidence to capture

Capture connector label, selected resource, region and workspace.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Use the ordinary synthetic connector form, separate from protected AWS setup or live scheduling.

## Execution status

Not run.
