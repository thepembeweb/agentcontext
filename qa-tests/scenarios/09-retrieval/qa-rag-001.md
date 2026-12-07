# QA-RAG-001 — Compare lexical, vector and hybrid search and resolve exact citations

## Metadata

- Test ID: QA-RAG-001
- Feature: Retrieval
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER → P-VIEWER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: Checkout reviewed publication and Jordan's Checkout read membership
- Estimated manual effort: 10 minutes
- Related specification: [Retrieval specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Verify authorized search options and concrete citation identities.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Query `checkout order processing`. For the no-match control use lexical query `zzqaqanoterm`.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Jordan open Checkout → **Search**. Set **Query**, choose `lexical` under **Strategy** and submit **Search**. | A reviewed checkout publication is returned with a revision, chunk and excerpt. |
| 2 | Use **Resolve exact citation** and **Open cited source revision** on a result. | The exact source revision resolves and the preview matches the evidence. |
| 3 | Repeat using `vector (simulated)` and `hybrid (simulated)` with **Apply deterministic reranking** selected for hybrid. | The strategies execute using local fixtures, with available score fields and authorized evidence. |

## Negative verification

Run the lexical no-match query and confirm no supporting chunk. Switch workspace/account when checking exclusion of a source with withdrawn authority.

## Evidence to capture

Capture query, strategy, actual titles and document/revision/chunk IDs.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Local ranking and simulated embeddings establish fixture behavior. No provider-backed scoring thresholds are asserted.

## Execution status

Not run.
