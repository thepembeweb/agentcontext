# QA-GOV-002 — Correlate approval audit with a trace and the authorized actors

## Metadata

- Test ID: QA-GOV-002
- Feature: Governance
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-JIRA-REVIEWER and P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Synthetic Jira follow-up (`jira-follow-up`)
- Required fixture: Successful [QA-HITL-001](../14-human-approvals/qa-hitl-001.md) in the same generation
- Estimated manual effort: 9 minutes
- Related specification: [Governance specification](../../../specs/06-governance.md)
- Related automated tests: [jira-write.spec.ts](../../../apps/web/tests/jira-write.spec.ts)

## Objective

Verify audit and execution evidence identifies the expected actors, policy and attempt.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Audit action `approval:consumed`, resource type `approval`, outcome `success`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Maya open **Audit logs**, set **Filter by action**, **Resource type**, and **Outcome**, then choose **Apply filter**. | One matching successful decision-consumption record can be inspected in the clean generation. |
| 2 | Open its **Details**. | The audit event identifies the execution and relevant invocation, attempt, and policy fields. Requester matches Daniel. |
| 3 | As Daniel open the completed run in **Executions** → **Open execution in Trace Explorer**. Select an approval observation and open **Inspect approval preview**, **Inspect audit event** or **Inspect policy revision** when available. | The run, approval and exact policy revision correlate with the same synthetic operation. |

## Negative verification

As Jordan verify restricted review evidence is unavailable. Record only sanitized fields.

## Evidence to capture

Capture audit event ID, policy revision, run ID, requester and reviewer identity from their authorized surfaces.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Process-local logs do not establish tamper resistance or durable production audit.

## Execution status

Not run.
