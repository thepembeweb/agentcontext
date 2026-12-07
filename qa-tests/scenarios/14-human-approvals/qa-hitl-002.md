# QA-HITL-002 — Deny a pending synthetic Jira Task before dispatch

## Metadata

- Test ID: QA-HITL-002
- Feature: Human approvals
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER → P-JIRA-REVIEWER → P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Synthetic Jira follow-up (`jira-follow-up`)
- Required fixture: Fresh Jira follow-up generation; follow the first two stages of [QA-HITL-001](qa-hitl-001.md)
- Estimated manual effort: 8 minutes
- Related specification: [Human approvals specification](../../../specs/06-governance.md)
- Related automated tests: [governed.execution.integration.ts](../../../apps/api/test/governed.execution.integration.ts)

## Objective

Verify a denial prevents continuation into the synthetic write.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the same fixture task and a new pending approval.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Daniel proposes the task and Maya opens its pending detail. | Preview and requester are visible to the authorized independent reviewer. |
| 2 | As Maya choose **Deny for insufficient evidence**. | The pending request exits the inbox and its history shows the denied decision. |
| 3 | As Daniel return to the run and inspect its result and trace. | The error includes `APPROVAL_DENIED`. There is no completed synthetic Task result. |

## Negative verification

The original decision cannot be replayed to create a task. Expiry, changed parameters and withdrawn authority are separately pinned in the integration regression.

## Evidence to capture

Capture decision, run ID, final error code and absence of a provider acknowledgment.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Use the regression for approval-state races and stale pinned material.

## Execution status

Not run.
