# QA-KW-004 — Recover a partial Git source and save an exact repository selection

## Metadata

- Test ID: QA-KW-004
- Feature: Knowledge Workspace
- Priority: P1
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Independent Checkout with source connector capability
- Estimated manual effort: 10 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Verify missing-file detection and recovery after updating the source.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA Git source`; `demo/checkout`; `README.md, missing.md` then `README.md`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Knowledge Sources**, set provider GitHub, create a connector, then select Git as **Source type**. Add **Source name**, select the connector, then enter **Repository** and **File paths, comma-separated**. | The source is configured for the selected synthetic repository. |
| 2 | Choose **Preview selection**, then **Create source** and **Synchronize saved source**. | The preview identifies `missing.md` as unavailable, and sync reports a partial result. |
| 3 | Update the paths to `README.md`, use **Update source**, then **Synchronize saved source** again. | Sync reports recovery and queues ingestion for the corrected exact file. |

## Negative verification

Keep the missing-file path synthetic. Previewing alone does not save a source.

## Evidence to capture

Capture partial and recovery messages and stable selected repository.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses synthetic data in the selected fixture. See the runtime guide for persistence and authority boundaries.

## Execution status

Not run.
