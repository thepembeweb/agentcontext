# QA-KW-002 — Create, edit, tag and promote a Quick Note

## Metadata

- Test ID: QA-KW-002
- Feature: Knowledge Workspace
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Checkout Architecture collection exists
- Estimated manual effort: 9 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Verify note editing, filtering and draft promotion.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Title `QA retry note`; content `First observation`; tags `qa, retry`; edited content `Updated observation`; slug `qa-retry-note`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Quick Notes**; set **Note title**, **Note content** and **Note tags, comma-separated**. Choose **Create note**. | The active note is displayed. |
| 2 | Set **Edit content**, choose **Save note**, then use **Search notes** and **Filter by tag** for `Updated observation` and `retry`. | The note is still visible and reports version 2. |
| 3 | Select the note for refinement, choose **Checkout Architecture** under **Target collection**, enter **Document slug** and choose **Promote to draft**. | A draft is created and the action reports the new draft title. |
| 4 | Choose **Archive note**. | The note advances to archived status. |

## Negative verification

A nonmatching tag hides it. Promotion leaves the resulting document unpublished.

## Evidence to capture

Capture the note/document IDs if displayed and note versions.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses synthetic data in the selected fixture. See the runtime guide for persistence and authority boundaries.

## Execution status

Not run.
