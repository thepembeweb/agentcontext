# QA-EXEC-003 — Publish and run an exact synthetic GitHub repository investigation

## Metadata

- Test ID: QA-EXEC-003
- Feature: Agent execution
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Platform scope from [QA-CON-002](../05-connectors/qa-con-002.md) in this generation
- Estimated manual effort: 14 minutes
- Related specification: [Agent execution specification](../../../specs/13-agent-runtime-execution-infrastructure.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Run a native synthetic investigation on one authorized repository.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Profile `QA repository reader`, repository `fixture-org/checkout` (60), question `Inspect the repository structure and summarize docs/README.md.`

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Agent Builder** → **Choose GitHub Repository Investigation v1**; enter **Profile name** and **Continue** through capabilities. Select the managed **Eligible GitHub connector** and checkout under **Authorized GitHub repository**. | The selected repository matches Platform enrollment and runbooks is absent. |
| 2 | Choose **Continue** → **Validate configuration** → **Create agent**. | The scoped profile version is published. |
| 3 | Open **My Agents**, select the new **Agent profile**, enter **Question** and **Send question**. | **Synthetic GitHub repository investigation** displays checkout evidence and `fixture-org/checkout · Repository 60`. |

## Negative verification

For current-authority and historical checks continue with QA-CON-003 before resetting.

## Evidence to capture

Capture setup, profile and run IDs plus the synthetic repository identity.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Live protected GitHub dispatch remains gated.

## Execution status

Not run.
