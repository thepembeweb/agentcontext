# QA-GOV-001 — Manage scoped tool policies and stop a prohibited Jira operation

## Metadata

- Test ID: QA-GOV-001
- Feature: Governance
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Synthetic Jira follow-up (`jira-follow-up`)
- Required fixture: Fresh Jira follow-up generation
- Estimated manual effort: 12 minutes
- Related specification: [Governance specification](../../../specs/06-governance.md)
- Related automated tests: [governance-ui.spec.ts](../../../apps/web/tests/governance-ui.spec.ts)

## Objective

Verify policy authoring, precedence and native enforcement before an approval or synthetic write.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA block Jira`; tool `jira-create-issue@1`; exact CHECKOUT project; effect `deny`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Governance** → **Open Tool Policies** → **Create policy**. Fill **Policy name**, select **Tool or family**, and choose the exact CHECKOUT **Connector and resource scope**. Check that **Effect** is `deny`, then **Save policy**. | A visible active policy is scoped to the exact Jira tool and project. |
| 2 | Open **My Agents**, select Checkout follow-up and **Propose checkout Task**. Inspect the run and **Approval Inbox**. | The run reports `TOOL_POLICY_DENIED`. No pending approval or task appears. |
| 3 | Return to Tool Policies. Use the policy row's **Disable**, then **Enable**. Use **Retire** → **Confirm retirement** after capturing evidence. | Lifecycle states update, then the retired policy leaves the active list. |

## Negative verification

Use QA-HITL-001 in a clean generation as the approval-required control. Compare a read-only Lambda policy in the Lambda scenario with the Jira write policy.

## Evidence to capture

Capture policy ID/revision, effect, scope and run status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Demo audit history has phase-specific persistence. This case establishes synthetic enforcement. The protected worker integration exercises withdrawal of an Independent Jira Task policy during provider verification, before the durable issue decision. [M6.10d.3](../../../docs/milestone-6/m6.10d.3-protected-jira-task-creation.md)

## Execution status

Not run.
