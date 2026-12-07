# QA-KW-006 — Withdraw the source of a published Managed GitHub revision

## Metadata

- Test ID: QA-KW-006
- Feature: Knowledge Workspace
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Partial
- Persona: P-ORG-OWNER → P-KNOWLEDGE-EDITOR → P-KNOWLEDGE-OWNER → P-AGENT-OWNER as Engineering viewer ([login and roles](../../fixtures/personas.md))
- Workspace: Engineering Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: In this generation, enroll Engineering with QA-CON-002 and ingest via [QA-KW-005](qa-kw-005.md); create an active Engineering collection if needed
- Estimated manual effort: 20 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Prove original source authority still governs published and cited derived content.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use exact runbooks repository 61, an Engineering collection and a distinctive sentence from the ingested snapshot.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | As Sam in Engineering, run the refinement/convert/submit workflow from [QA-KR-001](../08-knowledge-refinery/qa-kr-001.md) using the Engineering job and collection instead of Checkout. As Maya approve and publish the resulting revision. | A separate reviewer publishes and the revision becomes searchable with original source provenance. |
| 2 | As an Engineering viewer, search for the distinctive sentence and use **Resolve exact citation** → **Open cited source revision**. Keep or record the safe citation URL. | The viewer can resolve the exact revision while authority is current. |
| 3 | As organisation owner return to the Managed GitHub setup. Choose Engineering in **Share workspace**, uncheck repository 61 and use **Restrict workspace share**. | The workspace scope becomes revoked. Platform's checkout share remains active. |
| 4 | As the same viewer, repeat the search and revisit the exact citation. As Maya try **Synchronize saved source** if the old source is still listed. | The restricted citation and derived content are unavailable. The old source cannot synchronize against withdrawn authority. |

## Negative verification

Verify a separately authorized manual publication remains searchable. Use Daniel as the Engineering viewer provided by the Knowledge Assistant scenario, or explicitly invite Jordan as an Engineering viewer before starting.

## Evidence to capture

Capture source/snapshot/revision and viewer IDs and the withdrawal status. Leave protected content out of evidence after revocation.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The scenario regression constructs some provenance prerequisites through canonical APIs. Follow the visible refinery flow here and record a block if the UI cannot produce the required source-backed publication. See KNOWN-ISSUES for the protected deployment concern.

## Execution status

Not run.
