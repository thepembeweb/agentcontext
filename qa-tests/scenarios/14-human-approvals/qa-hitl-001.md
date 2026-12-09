# QA-HITL-001 — Approve one synthetic Jira Task as an independent reviewer

## Metadata

- Test ID: QA-HITL-001
- Feature: Human approvals
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER → P-JIRA-REVIEWER → P-AGENT-OWNER; P-VIEWER denial control ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Synthetic Jira follow-up (`jira-follow-up`)
- Required fixture: Checkout follow-up profile, independent Maya Platform membership, separate browser profiles
- Estimated manual effort: 12 minutes
- Related specification: [Human approvals specification](../../../specs/06-governance.md)
- Related automated tests: [jira-write.spec.ts](../../../apps/web/tests/jira-write.spec.ts)

## Objective

Confirm the approved material matches exactly one external-write intent in the synthetic provider.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Project `CHECKOUT`; type `Task`; summary `Investigate checkout latency`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel open **My Agents**, select **Checkout follow-up**, choose **Propose checkout Task**, and keep this browser open. | The run is awaiting an independent decision and no synthetic Task result exists yet. |
| 2 | As Maya in another browser open Platform → **Approval Inbox** and select the one pending approval ID. | **Approval detail** shows Simulated Jira, CHECKOUT, Task, the proposed summary, requester `user-daniel` and governing policy. |
| 3 | Choose **Approve operation**, review **Confirm approval**, then choose **Confirm this operation**. | Daniel's run resumes and shows **Synthetic Jira Task created**, with `CHECKOUT-1` in the clean generation. |
| 4 | In Maya's **Approval Inbox**, choose `history` under **Approval status** and reopen the same ID. | The decision is historical, with no second approval available. |

## Negative verification

In a separate Jordan session, use **Executions** → **Review an operation** before approving. Jordan sees **No visible approvals.** Verify the requester cannot approve their own request.

## Evidence to capture

Capture request ID, run ID, reviewer/requester and final Task ID. Use QA-GOV-002 to correlate audit.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case exercises Managed synthetic Jira Task creation. The protected Independent Jira tests use the canonical approval lifecycle under both deterministic secret providers. They cover reapproval after rotation, expiry, reviewer withdrawal and cancellation of an unissued attempt. M6.10d.3 adds exact site, project, Task type and visible input to the creation review before protected dispatch and settlement. The manual status below applies to the Managed scenario. [M6.10d.2](../../../docs/milestone-6/m6.10d.2-independent-jira-write-authority.md) · [M6.10d.3](../../../docs/milestone-6/m6.10d.3-protected-jira-task-creation.md)

## Execution status

Not run.
