# QA-KW-003 — Synchronize a synthetic Confluence source and inspect exact provenance

## Metadata

- Test ID: QA-KW-003
- Feature: Knowledge Workspace
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Independent Checkout and no pre-existing QA Confluence connector
- Estimated manual effort: 11 minutes
- Related specification: [Knowledge Workspace specification](../../../specs/05-knowledge-workspace.md)
- Related automated tests: [knowledge.spec.ts](../../../apps/web/tests/knowledge.spec.ts)

## Objective

Verify source selection, sync idempotence, ingestion and current access.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`QA Confluence` connector; `QA source` name; `https://example.test/docs` page URL.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Knowledge Sources**. Fill **Connector name** and choose **Create connector** with Confluence provider, then **Test simulated connection**. | The connector is active and the result states no external service was contacted. |
| 2 | Select **Source type** Confluence, set **Source name** and **Connector**, fill **Page URL**, use **Preview selection**, then **Create source**. | Preview shows the synthetic checkout text and the saved source editor opens. |
| 3 | Use **Synchronize saved source**, inspect **Accessible snapshot history**, then **Run ingestion**. | One job is queued and completes. **Candidate claims (unverified)** and the source snapshot are visible. |
| 4 | Synchronize again; edit **Source name** and choose **Update source**. | The same content creates no new snapshot/job. The revised configuration is visible. |

## Negative verification

Disable the connector after recording evidence. **Test simulated connection** reports it is disabled. For an exact source grant denial, see QA-IAM-001 and the source withdrawal regression.

## Evidence to capture

Capture source ID, snapshot/job IDs and status.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

This case uses synthetic data in the selected fixture. The separate protected fixture checks exact saved-source acquisition, signed provenance, bounded continuation and preservation of prior inventory on incomplete sync. The protected deterministic fixture exercises the original Independent reviewer denial, exact review entitlement, expiry, revocation, canonical publication and independent citation authorization. [M6.10e](../../../docs/milestone-6/m6.10e-authorized-confluence-reads.md)

## Execution status

Not run.
