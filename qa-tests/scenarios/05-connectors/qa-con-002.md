# QA-CON-002 — Activate Managed GitHub and enroll distinct repository scopes

## Metadata

- Test ID: QA-CON-002
- Feature: Connectors
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER → P-AGENT-OWNER → P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents and Engineering Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: GitHub management panels and synthetic fixture repositories
- Estimated manual effort: 15 minutes
- Related specification: [Connectors specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Establish separate Agent and Knowledge scopes from one synthetic installation.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`fixture-org/checkout` for Platform and `fixture-org/runbooks` for Engineering.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As owner open **Organisation** → **Managed GitHub App**. Use **Create GitHub setup**, **Load approved App credential**, **Begin fixture installation**, **Confirm installation**, then **Discover repositories**. | Fixture repository inventory appears without external sign-in. |
| 2 | Select both repositories under **Repository selection**. Use **Save repository selection** → **Verify selected repositories**. | Both repositories are selected and verified. |
| 3 | Choose Platform under **Share workspace**, select only checkout under **Workspace repositories**, use **Enroll workspace**, then **Activate GitHub connector**. | The setup shows **Active · 2 selected**, and Platform has just checkout. |
| 4 | Choose Engineering, select only runbooks and **Enroll workspace**. As Daniel use the GitHub builder's **Authorized GitHub repository** picker. As Maya look for runbooks in Engineering **Knowledge Sources**. | Each picker exposes its exact enrolled repository. |

## Negative verification

Verify runbooks is absent from the Platform picker and checkout absent from Engineering's connector resources.

## Evidence to capture

Capture setup ID and workspace repository selections. Exclude credential dialogs.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Fixture mode only. Authorize no external GitHub App or PAT.

## Execution status

Not run.
