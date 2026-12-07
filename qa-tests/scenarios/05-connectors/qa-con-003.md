# QA-CON-003 — Withdraw a Managed GitHub share and check historical evidence

## Metadata

- Test ID: QA-CON-003
- Feature: Connectors
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER and P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Managed setup from [QA-CON-002](qa-con-002.md) and successful run from [QA-EXEC-003](../11-agent-execution/qa-exec-003.md) in this generation
- Estimated manual effort: 9 minutes
- Related specification: [Connectors specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Verify repeated execution and historical evidence recheck current share authority.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the Platform checkout repository share and the prior synthetic execution.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Daniel keep the completed GitHub result available in one browser profile. Record its execution ID and visible protected evidence. | The completed run has repository evidence before revocation. |
| 2 | In the owner browser open **Organisation** → **Managed GitHub App**, reopen the setup and select Platform under **Share workspace**. Uncheck **Repository 60** in **Workspace repositories** and choose **Restrict workspace share**. | Platform's workspace scope becomes inactive. The separate Engineering enrollment is unchanged. |
| 3 | Return to Daniel, refresh the execution in **Executions** and try the same profile in **My Agents**. | The old protected repository data is withheld and the revoked profile binding cannot admit a fresh read. |

## Negative verification

Confirm Engineering can still select its enrolled runbooks repository in **Knowledge Sources**.

## Evidence to capture

Capture pre/post scope, run ID and denied/unavailable status without copying raw provider content.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The fixture proves local current-authority behavior. Outstanding protected deployment concerns are listed in Known issues.

## Execution status

Not run.
