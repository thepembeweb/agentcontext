# QA-AB-001 — Validate and publish a scoped Knowledge Assistant

## Metadata

- Test ID: QA-AB-001
- Feature: Agent Builder
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: Published checkout knowledge and Daniel's linked viewer membership
- Estimated manual effort: 12 minutes
- Related specification: [Agent Builder specification](../../../specs/04-agent-framework.md)
- Related automated tests: [agent-builder.spec.ts](../../../apps/web/tests/agent-builder.spec.ts)

## Objective

Build a runnable agent with an exact knowledge binding.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Profile `QA Checkout Assistant`; choose a reviewed Checkout collection; question `How does checkout order processing work?`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Agent Builder** → **Choose Knowledge Assistant v1**. Set **Profile name** and select **Continue** through the identity and capabilities stages. | The resources stage requires an eligible knowledge scope. |
| 2 | Select an authorized Checkout collection, choose **Continue**, then **Validate configuration**. | Configuration becomes ready for publication; **Create agent** is enabled after validation. |
| 3 | Choose **Create agent**, then **Test agent**, enter **Question** and **Run test**. | A profile version is created and a real result in Simulated or labelled replay in Mock returns the answer surface. |

## Negative verification

Before selecting a binding, confirm **Continue** is disabled. Do not select a source outside Daniel's authorized knowledge scope.

## Evidence to capture

Capture profile version and binding name, validation status and run ID.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Only supported system templates and model/limit controls are expected. Inspect **Max output tokens** only where exposed by the selected template.

## Execution status

Not run.
