# QA-KW-001 — Create a collection and import Markdown draft revisions

## Metadata

- Test ID: QA-KW-001
- Feature: Knowledge Workspace
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Independent Checkout and empty name for test collection
- Estimated manual effort: 12 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Import a supported local file into a selected collection and check it stays unpublished.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Create local `qa-atlas.md` containing `# QA Atlas`, a blank line and `Mercury handles QA Atlas order processing.`

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Collections** under Checkout. Fill **Collection name** with `QA Atlas Collection` and choose **Create collection**. | The new active collection is visible. |
| 2 | Select the collection and use **Import Markdown files** to choose `qa-atlas.md`. Open the new `(draft)` entry. | The Markdown becomes a draft in that collection and the preview contains the test sentence. |
| 3 | Use the revision comparison controls when a second revision exists, and open **Knowledge** to inspect freshness. | The selected draft revision is distinguishable and no searchable version exists before publication. |

## Negative verification

Attempt to import a `.txt` file or inspect the picker filter. The unsupported file should not become a new Markdown document.

## Evidence to capture

Capture collection/document labels and revision status. Remove the local test input after completing dependent cases.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Import creates Markdown drafts into a collection. Bulk import of a collection object has no current UI.

## Execution status

Not run.
