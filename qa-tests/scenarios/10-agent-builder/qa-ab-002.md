# QA-AB-002 — Edit a published profile into a new version

## Metadata

- Test ID: QA-AB-002
- Feature: Agent Builder
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: Published **QA Checkout Assistant** from [QA-AB-001](qa-ab-001.md)
- Estimated manual effort: 9 minutes
- Related specification: [Agent Builder specification](../../../specs/04-agent-framework.md)
- Related automated tests: [agents.spec.ts](../../../apps/web/tests/agents.spec.ts)

## Objective

Verify changing configuration publishes a new immutable version.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Edit one supported setting or authorized knowledge selection; retain a valid required binding.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Navigate to **Agents** and open QA Checkout Assistant. Inspect the current configuration and version history. | The template and initial published version are visible. |
| 2 | Choose **Edit configuration**, change an available setting or authorized selection, then **Review configuration** → **Save profile version**. | Current version advances and the previous immutable version remains in history. |
| 3 | Open **My Agents** and reselect QA Checkout Assistant. | New runs use the current published configuration. Existing run history identifies its original version. |

## Negative verification

Try to save without a required binding or with an unavailable connector. The invalid configuration cannot replace the current version.

## Evidence to capture

Capture version/binding IDs before and after.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

**Disable profile** blocks new runs when lifecycle access is available. The version remains in history. Archive semantics are outside this case.

## Execution status

Not run.
