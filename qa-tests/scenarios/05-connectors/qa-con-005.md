# QA-CON-005 — Verify a synthetic Independent AWS connector inside its owning workspace

## Metadata

- Test ID: QA-CON-005
- Feature: Connectors
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: QA Independent Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Organisation permits Independent connectors; create a new Agent Workspace in Independent mode as in [QA-WS-001](../03-workspaces/qa-ws-001.md)
- Estimated manual effort: 11 minutes
- Related specification: [Connectors specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [connector-governance.spec.ts](../../../apps/web/tests/connector-governance.spec.ts)

## Objective

Verify a workspace-owned synthetic connector remains inside its explicit owner and workspace scope.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Workspace `QA Independent Agents`; synthetic connector `QA Independent AWS`; synthetic account `000000000001`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As owner select QA Independent Agents and open **AWS connectors**. Choose **Independent setup**, enter **Connector name** and **Synthetic account ID**, select **Workspace role** under **Authentication**, check `eu-west-1` under **Enabled regions**, then **Create synthetic connector** and **Verify connector**. | The created connector is identified as Independent, with synthetic verification status. |
| 2 | Find checkout in **Verified inventory**. In **Agent Builder** choose Lambda Insights and inspect **Eligible AWS connector** and its exact resource options. | The verified configuration and exact checkout binding are available inside the owning Independent workspace subject to current creator or delegated authority. |
| 3 | Switch to another workspace where you have membership and reopen **AWS connectors** or an agent connector picker. | The Independent connector is absent outside its owning workspace. |

## Negative verification

Without local workspace membership, organisation ownership alone supplies no operational use of the Independent connector. Use CON-001 for the Managed share comparison.

## Evidence to capture

Capture connector ID, ownership and exact scope.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The Independent setup's configured owner and exact delegation govern use. Keep this case to synthetic Vite/Fastify mode.

## Execution status

Not run.
