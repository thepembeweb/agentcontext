# QA-IAM-001 — Check workspace isolation and deny precedence on one agent

## Metadata

- Test ID: QA-IAM-001
- Feature: Permissions
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-AGENT-OWNER → P-RESTRICTED → P-VIEWER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents and Restricted Security Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Explicit resource denial (`explicit-resource-denial`)
- Required fixture: Lambda Investigator, Taylor's seed deny, Jordan's observer role
- Estimated manual effort: 12 minutes
- Related specification: [Permissions specification](../../../specs/06-governance.md)
- Related automated tests: [index.test.ts](../../../packages/demo-runtime/src/index.test.ts)

## Objective

Prove organisation administration is distinct from membership, and deny overrides a matching allow.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Taylor, Lambda Investigator, action `agent:read`, effect `allow`; preserve the existing deny.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As organisation owner inspect **Workspaces** and attempt to enter Platform operational resources without membership. | Organisation administration is available. Seeded Platform data is unavailable without membership. |
| 2 | As Daniel select Platform → **Resource access**. Select Agent, Lambda Investigator, user Taylor and `agent:read`. Use **Evaluate access** and inspect current grants. | Taylor's exact deny is listed and access is denied. |
| 3 | Use effect `allow` and **Add grant**, then check the same action again. Switch to Taylor and open **Agents**. | The deny still takes precedence. Lambda Investigator is absent. |
| 4 | Switch to Jordan and inspect the **Workspace** selector. | Restricted Security Agents is unavailable. |

## Negative verification

If Taylor sees the agent after the matching allow, record the effective decision, matching grant rows and current workspace before cleanup.

## Evidence to capture

Capture the agent ID, grant effect and actor names.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

A role or separate connector share may govern execution actions independently of agent read.

## Execution status

Not run.
