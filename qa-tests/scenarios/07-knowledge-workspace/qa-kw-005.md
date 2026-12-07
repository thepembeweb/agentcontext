# QA-KW-005 — Ingest the exact Managed GitHub repository shared to Engineering

## Metadata

- Test ID: QA-KW-005
- Feature: Knowledge Workspace
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Engineering Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Engineering enrollment in [QA-CON-002](../05-connectors/qa-con-002.md)
- Estimated manual effort: 11 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Prove that a Managed Git source consumes only an explicitly shared repository.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Source `QA Managed repository README`; repo `fixture-org/runbooks` (61); ref `main`; directory `docs`; path `docs/README.md`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open Engineering → **Knowledge Sources**. Select Git under **Source type**, fill **Source name**, choose the Managed **Connector**, and select runbooks under **Shared resource**. | The workspace scope admits runbooks only. |
| 2 | Fill **Branch, tag or commit**, **Directory** and **File paths, comma-separated**. Choose **Create source**, then **Synchronize saved source**. | One snapshot and ingestion job are created. |
| 3 | Choose **Run ingestion** and inspect **Accessible snapshot history**. | Ingestion reaches `completed · completed · 100%` and records the exact origin. |

## Negative verification

Verify checkout is outside the Engineering share. Keep the source for a dependent withdrawal case rather than switching to a new generation.

## Evidence to capture

Capture repository ID, source and snapshot IDs, and job outcome.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This workflow uses a synthetic repository snapshot, including in Simulated.

## Execution status

Not run.
