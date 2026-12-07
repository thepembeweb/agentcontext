# QA-WS-001 — Create a Managed Agent and an Independent Knowledge workspace

## Metadata

- Test ID: QA-WS-001
- Feature: Workspaces
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Organisation, then new workspaces ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: New organisation (`new-organisation`)
- Required fixture: Active bootstrap owner, no operational workspaces
- Estimated manual effort: 9 minutes
- Related specification: [Workspaces specification](../../../specs/12-connector-access-modes.md)
- Related automated tests: [index.test.ts](../../../packages/demo-runtime/src/index.test.ts)

## Objective

Verify initial workspace creation, ownership and navigation.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA Agent Operations` (Agent Workspace, Managed), `QA Notes` (Knowledge Workspace, Independent).

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Workspaces** as owner and select **Create workspace**. Fill **Workspace name**, choose **Workspace type** and **Connector access mode**, then **Create workspace**. | QA Agent Operations is listed as Agent and Managed and the creator has its owner membership. |
| 2 | Repeat for QA Notes using Knowledge and Independent. | QA Notes appears independently with the requested mode. |
| 3 | Use the top-bar **Workspace** selector to open each, then open **Agents** or **Knowledge** where respectively available. | Navigation reflects the selected workspace type and the newly created workspace has no carried-over feature data. |

## Negative verification

Before creating a membership for a test member, verify they cannot select either workspace in a standard fixture or add a new member and verify only the assigned workspace appears.

## Evidence to capture

Capture both names, actual generated identifiers if shown and selected mode.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

New organisation loads persistent identities only. Provision any other actor within this generation.

## Execution status

Not run.
