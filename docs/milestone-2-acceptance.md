# Milestone 2 Acceptance Checklist

## Knowledge workspace, retrieval and evaluation

- [x] Collections, documents, immutable revisions, Quick Notes, sources,
  connectors, ingestion, Refinery interviews, publication reviews, chunked
  indexing, retrieval with citations and deterministic evaluations work in
  browser mock and simulated HTTP modes with identical contracts.
- [x] Publication uses the approved policy model
  ([ADR 005](./adr/005-knowledge-publication-approval.md)): independent review
  or owner self-approval, organisation override, approval invalidation with
  preserved history, and indexing state separate from review state.
- [x] A replacement publication becomes searchable only after deterministic
  indexing succeeds; failures retain the prior searchable revision and can be
  retried.
- [x] Retrieval, citations, evaluation references and the knowledge graph are
  filtered by current workspace, resource, source-note, Refinery, ingestion,
  source, connector-share and organisation-connector authorisation, with
  batched checks and fail-closed revalidation.
- [x] Evaluations use immutable dataset versions, version-pinned runs, explicit
  fixed-k metric definitions and documented RAGAS compatibility boundaries;
  cases always run as the authenticated user.
- [x] All simulated behaviour (connectors, embeddings, rerank heuristic,
  metrics) is labelled simulated and deterministic; no external service, model
  provider, database or credential is used.

## Original review findings (M2-001 … M2-010)

| Finding | Resolution evidence |
|---|---|
| M2-001 prior index preserved during edits/review | `indexPublication`/`commitReview` keep the prior searchable revision; HTTP test "submits, approves, publishes and archives" and indexing-failure journey |
| M2-002 separate indexing state, retained prior index, retry | `Publication.indexingStatus`, deterministic failure scenario, `retryPublicationIndexing` HTTP + browser tests |
| M2-003 revalidation races (grant expiry, revocation, policy) | `RetrievalService.searchCore`/`revalidate`, demo-runtime race tests, HTTP race test "fences publication approvals…" |
| M2-004 evaluations as current principal with protected labels | `EvaluationService` principal pinning + non-auditing preview; HTTP evaluation test asserts no synthetic deny audits |
| M2-005 fixed-k metrics with hand-calculated edge cases | `caseMetrics` + `evaluation.test.ts` hand-computed values |
| M2-006 filters, availability, diagnostics, citations, rerank | `searchWithDiagnostics`, `getCitation`, rerank heuristic; HTTP lifecycle test |
| M2-007 reviewer eligibility rechecked at publication | `PublicationService.publish` invalidation; race test covers membership removal, suspension, grant revocation and expiry |
| M2-008 synthetic Confluence page/page-tree scope + revocation | Managed page-tree HTTP test and browser connector journeys in both modes |
| M2-009 immutable dataset versions, pinned runs, comparisons | Evaluation endpoints, strategy comparison UI, version pinning tests |
| M2-010 freshness, seeded graph, demo walkthroughs | Knowledge overview + Graph Explorer panels and browser tests |

## Close-out findings (M2-F01 … M2-F07)

| Finding | Resolution evidence |
|---|---|
| M2-F01 retrieval diagnostics consistency | `searchCore` captures the complete candidate set (authorised documents + retained indexed publications) before and after ranking/revalidation, reruns on change and fails closed after bounded instability; grant expiry is detected without an access-revision change. Unit tests in `retrieval.test.ts` (mid-flight expiry, stability, fail-closed) and the HTTP grant-expiry regression in "preserves historical citations…" |
| M2-F02 historical citation continuity | `getCitation` resolves the exact requested published/superseded indexed revision under current authorisation, never redirecting or exposing drafts. HTTP tests cover revision 1 before and after replacement, revoked connector share, archived publication, expired (deny) grant and cross-workspace access |
| M2-F03 historical evaluation reference access | `historicalReferenceIds` separates inspection/run access from authoring; datasets and runs stay inspectable after replacement publications and vanish on real revocation. HTTP tests in the continuity and managed-connector scenarios |
| M2-F04 complete reviewer provenance authorisation | `publish` validates reviewer identity, membership, document/publication permissions and the full provenance chain via the reviewer's preview-accessible snapshot (Refinery session → ingestion job → source → connector scope → shares → organisation policy), with proof-revision fencing. HTTP test "invalidates approvals when the reviewer loses originating connector access" |
| M2-F05 source-aware knowledge freshness | `getKnowledgeFreshness` endpoint + `KnowledgeFreshnessService` report latest source snapshot vs published snapshots (content hash), last successful sync, publication timestamp, optional per-collection review interval, unpublished drafts and indexing state, all from the injected clock. HTTP test "reports source-aware knowledge freshness deterministically"; overview UI offers a refinement path for newer material |
| M2-F06 evidence availability semantics | `evidenceSufficiency` renamed to `evidenceAvailability` (`available`/`unavailable`) across domain, contracts, OpenAPI, services, UI, docs and tests; documented as not a semantic sufficiency judgement (deferred to M3) |
| M2-F07 final acceptance evidence | This document, reconciled spec status in `specs/05-knowledge-workspace.md`, updated [contract parity](./contract-parity.md) and the pull request description with final commit and CI links |

## Residual hardening findings (M2-R11 … M2-R13)

| Finding | Resolution evidence |
|---|---|
| M2-R11 Provenance expiry fencing | Originating grant deadlines now flow through the provenance chain (`SourceService.filterIngestion` → `IngestionService.filterVisibleJobsWithValidity` → `RefineryService.filterDocumentProvenance` → `KnowledgeService.documentProvenanceValidity`) and join the combined reviewer and publisher proofs in `PublicationService.publish`; the store's `matchesKnowledgeProof` enforces the earliest deadline atomically at the publication commit. Unit tests in `publication.test.ts` verify deadline combination and expiry between provenance validation and commit |
| M2-R12 Multi-resource freshness | Each source persists `currentSnapshotIds` (the snapshot membership of its last successful synchronisation, validated by the store); freshness compares per stable `externalResourceId` and reports `changedResourceIds`, `addedResourceIds` and `removedResourceIds` instead of relying on one latest snapshot hash. Unit test in `freshness.test.ts` plus the end-to-end collection-source HTTP regression "detects changed, added and removed source resources by stable identifier" in both modes |
| M2-R13 Freshness response authorisation | `KnowledgeFreshnessService` obtains snapshots only through `SourceService.listSnapshotsWithValidity`, which applies source and per-snapshot access checks and returns the access revision and earliest applicable grant deadline. Freshness filters published references to that authorised snapshot set, then re-reads and compares the authorised source and snapshot set before returning; changed eligibility reruns and persistent instability fails closed. The focused `freshness.test.ts` regression keeps the published document accessible while a newly acquired source resource becomes inaccessible between calculation and final revalidation, and verifies that its identifiers, timestamp and freshness indicators are absent. Existing tests also cover access-set changes, flapping, and expired originating grants. |

## Test counts (local, this revision)

| Suite | Count |
|---|---|
| `@agentcontext/contracts` unit | 14 passed |
| `@agentcontext/adapters-mock` unit | 32 passed |
| `@agentcontext/application` unit | 110 passed |
| `@agentcontext/demo-runtime` | 35 passed |
| `@agentcontext/agent-framework` | 3 passed |
| `@agentcontext/api` shared HTTP contract (mock + simulated) | 122 passed |
| Playwright mock project | 30 passed, 2 skipped |
| Playwright simulated project | 31 passed, 1 skipped |

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:contract`,
`pnpm check:boundaries`, `pnpm check:openapi` and `pnpm build` all pass.

## Contract parity

Every declared operation, including `searchKnowledge`, `getCitation`,
`getKnowledgeFreshness` and the evaluation endpoints, is exercised against both
the MSW browser mock and the simulated Fastify server with schema-validated
responses; see [contract parity](./contract-parity.md). The coverage assertion
fails when an operation lacks a shared suite entry, and `check:openapi` gates
drift between the Zod contracts and `packages/contracts/openapi.json`.

## Flagship demo instructions

Run `pnpm install`, then either mode:

- Mock mode: `pnpm dev` and open the printed Vite URL (MSW in-browser backend).
- Simulated mode: `pnpm dev:simulated` (Fastify on 3001 + Vite frontend).

Sign in as `maya@example.test` (password `Synthetic-demo-password-2026!`),
select the Checkout Knowledge workspace and open the Knowledge overview. The
overview lists the five journeys with navigation: Managed enterprise,
Independent developer, Organisation publication restriction, Connector
revocation, and Indexing failure and retry (via the Demo environment panel).
Search, Citations, Knowledge Evaluations and the Graph Explorer demonstrate
retrieval, historical citations and deterministic evaluation.

Synthetic mock-mode screenshots:
[knowledge freshness overview](./screenshots/m2-knowledge-freshness.png),
[search with evidence availability and citation](./screenshots/m2-search-citations.png),
and [evaluation run](./screenshots/m2-evaluations.png).

## Known limitations

- Embeddings, vector/hybrid scores and the rerank heuristic are deterministic
  local simulations, clearly labelled; no semantic generalisation is claimed.
- Evidence availability only records that authorised evidence was retrieved;
  semantic sufficiency assessment is deferred to the M3 Knowledge Assistant.
- No model-based relevance judgement, generated answers or live RAGAS
  evaluation; metrics are retrieval-only.
- Connectors, source content and ingestion analysis are synthetic; no live
  external polling, MongoDB, AWS or real credentials.
- Superseded publications are retained indefinitely in the demo stores; no
  retention policy or archival tooling beyond explicit publication archiving.
- Workspace knowledge state is ephemeral in both demo modes; only organisation
  identity state persists in simulated mode.

## Status

Local acceptance is complete for M2-001 … M2-010 and M2-F01 … M2-F07. The
[pull request checks](https://github.com/thepembeweb/agentcontext/pull/4/checks)
identify the final commit and the hosted Linux and Windows CI runs. Independent
final approval is required before merge; none is implied.
