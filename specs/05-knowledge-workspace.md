# Knowledge workspace and RAG specification
## Protected Confluence review

A current independent content entitlement can support an exact, named publication-review authorization. The projection, publication, indexing and consumption each use their own authorization checks. Live protected disclosure and retained distribution remain gated on verified upstream freshness. [ADR 009](../docs/adr/009-governed-knowledge-publication-review-authority.md)

## Data model
Workspace, collection, document, revision, quick note, source, connector, ingestion job, claim, evidence, refinement session, publication, chunk, retrieval result and evaluation run. Knowledge resources are workspace-scoped; connectors may be organisation-owned or workspace-owned. Collections are user-authored/imported full Markdown documents; Quick Notes lightweight tagged entries. Sources: collections, notes, Confluence, Jira, Git repos. Connectors separate credentials/configuration from source selection; one connector can support multiple sources. Managed and Independent modes with provider-permitted authentication and server-side secret custody. Atlassian Cloud uses app OAuth for Independent connections, subject to the [M6.10 authentication decision](../docs/adr/007-atlassian-cloud-authentication.md).
## Lifecycle
Create/import -> snapshot source -> parse and extract claims -> detect gaps/conflicts -> adaptive interview -> synthesize focused Markdown -> review -> approve/publish immutable revision -> index -> retrieve. Preserve original source locator, revision, timestamp and evidence type (source, interview, inferred); distinguish verified facts from claims. Contradictions unresolved until reviewed. User can edit, reject, or answer questions; draft not retrievable by default. Source sync creates new revision, not silent overwrite. Deletion/revocation invalidates index access.
The approved publication policy and invalidation rules are recorded in
[ADR 005](../docs/adr/005-knowledge-publication-approval.md). Workspace and
organisation owners can configure publication policies in both demo runtimes.
Document revisions can be submitted, reviewed, approved, published, superseded
and archived. The organisation restriction persists with identity state, while
workspace policy and publication records are ephemeral.
## Retrieval
Knowledge Access service accepts authenticated principal and authorised workspace scope; filter before retrieval and verify results before returning. Hybrid lexical/vector retrieval, configurable chunking, contextual enrichment, reranking, top-k and evidence sufficiency. Simulated retrieval deterministic; production Atlas Search/Vector Search and embedding provider later. Cite published revision/chunk and preserve original provenance. Abstain if evidence insufficient. Treat retrieved content as untrusted data, not instructions. GraphRAG demo seeded entities/relationships with provenance; real ontology definition, extraction, entity resolution and graph indexing deferred.
The current retrieval contract supports deterministic lexical/vector/hybrid
ranking, exact published-revision citations and batched permission filtering
before ranking. Collection filters select any listed collection; tag filters
require every requested tag (case-insensitive) on a document. Both run only
after document and Refinery provenance authorization. Retrieval captures the
authorisation revision, then rechecks workspace, collection, document and
source-note access after ranking. Refinery citations also revalidate the
session's current and original ingestion scopes, including original connector
resources, current shares and organisation Independent-connector policy. A
changed access revision fails the request closed. Eligibility can also change
without a revision bump — most notably when a time-limited grant expires — so
retrieval compares the complete diagnostic candidate set (authorised documents
plus retained indexed publications) before and after ranking and revalidation:
when it changed, the whole search reruns against the final set, and a bounded
number of unstable reruns fails closed. Results, authorised document counts,
eligible and matched chunk counts, ranking metadata and citations therefore
always describe one consistent final authorisation evaluation; authorisation
stays batched by document and ingestion job, not per chunk.
New searches retrieve only each document's active searchable revision. The
dedicated citation endpoint separates historical citation eligibility from
search eligibility: it resolves the exact requested published revision and
chunk — including superseded revisions — while the publication remains retained
(published or superseded and indexed, not archived), the document is not
archived, and the caller's current workspace, resource, source and connector
authorisation still permits access. It never redirects an old citation to a
newer revision and never exposes drafts or unindexed content; missing or
inaccessible references return not-found. Evaluation reference IDs use the same
source-provenance checks.
Responses report evidence availability as `available` only when at least one
authorized result is returned; the supporting chunk count is the returned result
count. Availability records only that authorized evidence was retrieved — it is
not a semantic judgement that the evidence suffices to answer the question;
semantic sufficiency assessment is deferred to the M3 Knowledge Assistant.
Retrieval diagnostics expose only counts after authorization and filtering:
eligible authorized documents, eligible indexed chunks, query matches and
returned results. Optional deterministic reranking is a local lexical heuristic:
body term coverage scores 1, title matches 2, heading matches 1.5 and a complete
query phrase adds 1; scores are normalized to 0-1. Ties use the original
retrieval score, chunk ordinal and stable chunk ID. It uses no model or external
provider. The simulated lexical/vector/hybrid scores remain deterministic and
are never presented as live relevance.
## UI
Workspace switcher, collections list/editor/version history, Quick Notes tags, source setup and sync status, refinery interview/review, publication queue, search results with citations, evaluation dashboard, graph explorer. Empty/loading/error/denied states. Markdown sanitisation and safe links.
The Knowledge overview reports source sync state and last successful sync time,
plus each accessible document's latest publication and active searchable
revision state. A dedicated freshness endpoint extends this per document with
the publication timestamp, indexing state, newer unpublished drafts, an
optional per-collection review interval with its deterministic due date, and —
for Refinery-derived documents — a per-resource comparison keyed by stable
external resource identifier. Each source persists the snapshot membership of
its last successful synchronisation; the freshness response reports changed
(content hash differs), added and removed resources relative to the snapshots
the published revision was refined from, where the simulated source model
supports each transition. Source changes, unpublished edits and indexing
failures are reported as distinct signals, all computed from locally
synchronised snapshots and the injected clock; synthetic sources are not
polled externally. The complete freshness response is revalidated against the
current access revision, grant expiry and authorised document set after the
asynchronous computation; eligibility changes rerun the calculation and
persistent instability fails closed so no inaccessible source metadata is
returned. When newer source
material exists, the overview offers authorised members a path into a new
refinement session from the latest ingestion. The seeded
Graph Explorer derives collections, documents, tags and recorded Quick Note or
Refinery provenance only from currently authorized collection and document
lists. It clears cached graph data on access loss, exposes revision provenance,
and does not infer entities or implement GraphRAG. The overview links to
walkthroughs for Managed enterprise, Independent developer, organisation
publication restrictions, connector revocation and indexing failure/retry;
each journey uses the existing local demo screens and deterministic scenarios.
## Collections/documents slice status
Both demo runtimes share collection and document operations, inherited authorisation,
audited writes, immutable draft revisions, optimistic revision checks, restore and
archive. Workspace owners can manage collection and document grants in Resource
access. collection activity shows the latest collection-level audit events to
users with workspace audit access; it does not include document revision events.
Import creates each selected Markdown file independently; a later failure
does not roll back earlier imports. Revision comparison displays the current
editor content alongside the selected saved revision. The Markdown preview supports GitHub-flavoured
tables and formatting, drops raw HTML, rejects unsafe link schemes and displays
image alt text without fetching remote images. Published revisions are indexed
into deterministic simulated Markdown chunks in both demo runtimes. The document
tracks its latest published revision separately from its active searchable
revision. Editing, review, change requests and approval do not remove the previous
indexed publication from search. A replacement publication transitions through
pending, indexing, indexed or failed; the prior authorized searchable revision
remains active until replacement indexing succeeds. Failed attempts can be
retried, indexing is idempotent, and the `indexing-failure` scenario injects a
deterministic replacement failure. Indexing runs synchronously in the local
adapter, so cancellation is not applicable. Search
filters before ranking and revalidates the accessible documents and active
revision after ranking, cites the exact published revision and chunk, and excludes
archived or unindexed content. Lexical scoring
uses term matching; vector and hybrid strategies use a deterministic local
hashed bag-of-words embedding with cosine similarity, computed at query time,
and hybrid ranks by the mean of both scores. No embedding provider, live vector
database or reranking model is used, and simulated scores are never presented as
live relevance.
Demo knowledge state
is in-memory and reset discards drafts.
## Quick Notes slice status
Both demo runtimes support permission-filtered notes with tags, editing,
optimistic version checks and archiving. Search and tag filtering operate on the
accessible notes returned to the browser. Selection for refinement is temporary;
the refinement workflow is not implemented. Promotion copies the saved active
note to an unpublished, unindexed draft and requires note read, workspace create
and collection update access. Promoted drafts continue to require current source
note read access, even if document grants allow access; changing or archiving a
note does not remove that restriction. The draft records the note ID and version,
but notes do not yet have immutable version history or complete provenance.
Access changes are polled in the UI and enforced authoritatively by the server.
## Sources and connectors slice status
Both demo runtimes support simulated Confluence, Jira and GitHub connector
creation, metadata updates, connection tests and disabling. Sources select a
collection, Quick Notes, Confluence page or space, Jira scope, or Git repository
scope. Connector tests never contact external services; credentials are not
accepted or returned. Source lists and reads also require read access to every
selected collection, note or connector. Connector access does not confer source
access. Owners can manage source and connector grants in Resource access.
Selections can be previewed and synchronized. External content is a fixed synthetic
fixture and never fetched from the supplied URL; collection previews include
accessible current drafts, and Quick Note previews include selected notes. Sync
appends immutable, content-hashed snapshots and queues a job only for changed
content or metadata; an unchanged sync is idempotent. A disabled connector yields
an explicit failed job and can be recovered by choosing another connector. The
Git fixture contains `README.md` and `docs/checkout.md`; selecting other paths
reports simulated failures. Partial imports retain successful snapshots and a
failed job, and a corrected selection queues the retained snapshots on retry.

The protected GitHub source pilot uses the same saved Git configuration and source
sync lifecycle. Foreground acquisition resolves one immutable commit, reads the
configured root under current connector authority and publishes source snapshots
with immutable file locators. Later ingestion processes the saved bytes under the
existing source and job permissions. [M6.9d runbook](../docs/milestone-6/m6.09d-authorized-github-reads.md)

Sync is started explicitly after creating the source. Demo records are in-memory
and reset discards snapshots and jobs. Queued jobs can be explicitly run,
cancelled, or retried. Deterministic extraction produces unverified candidate
claims and snapshot-linked excerpts, entities, potential conflicts, gaps and
questions; it never publishes content. Retrying source import failures repeats
synchronization against the current selection and returns the resulting new
job. No real PAT, secret storage or external connector integration exists.
These existing simulated connectors are workspace-owned and can only be created
in Independent workspaces. Workspace creation defaults to Managed; creators can
choose Independent for either workspace type. Workspace settings display and
change the mode, with an audited, atomic rejection if any local connector exists,
including disabled connectors. This conservative restriction protects existing
source references until controlled migration exists. Checkout Knowledge is an
explicit Independent demo fixture; other seeded workspaces are Managed.
Organisation owners can block Independent connectors. Policy changes and
direct denials are audited, and policy updates are durable with the organisation
identity. Blocked connector-derived snapshots, jobs and Refinery sessions are
not accessible; internal sources remain available. Client views poll for access
changes, and the initiating browser clears protected source and Refinery caches.
There is no credential cache in the simulated implementation. Organisation
owners can share selected synthetic GitHub repositories, Jira projects and
Confluence spaces, Confluence pages and page trees with Managed workspaces for read access. Sources, immutable
snapshots, ingestion and Refinery retain the original shared-resource scope;
revoking or narrowing a share removes access to affected derived content and
fences in-flight work. Managed selections use stable synthetic resource IDs;
Confluence page IDs and `tree:<page-id>` selections resolve only to matching
explicitly shared synthetic resources; a page-tree share is distinct from a
page-only share. Document listings and direct document reads also revalidate
Refinery provenance against the current source bindings and original connector
resource scope, so revoked imports are hidden across document, retrieval,
citation and evaluation access while unrelated manually authored knowledge
remains available. The shared HTTP regression exercises this full Confluence
page-tree lifecycle in both mock and simulated modes. Managed Confluence URL selections and Jira JQL/individual
issue selections remain unsupported because their upstream scope is not
established. No external URL is fetched. Connectors,
installations and shares are in-memory demo records, not live integrations.
Workspace and connector state is ephemeral; there is no persisted legacy workspace
store or migration implementation. A future durable adapter must migrate existing
workspaces with local bindings to Independent subject to organisation policy, and
empty workspaces to Managed without changing IDs or memberships. See
[connector access modes](12-connector-access-modes.md).
## Refinery slice status
A session starts from one completed ingestion job, which can contain multiple
snapshots. Both modes persist an in-memory session across requests and offer a
scripted questions, answer history, initially unverified claims and evidence,
gaps and potential conflicts, and an editable unpublished draft. Conflicts are
prioritized for manual clarification; answering does not automatically resolve
them or any gap. An answer to a source-derived gap or conflict question is
linked as unverified interview evidence for human reassessment. An unsupported answer leads to manual clarification rather
than a model-generated inference. Users can review claims and explicitly resolve
or reopen gaps and conflicts, with a rationale and evidence references recorded
in the session. Marking a claim verified requires `knowledge:publish` on its source and
evidence; this is a human assessment, not an external verification service.
Simulated mode runs each scripted transition through LangGraph; browser mode
uses the same application rules without importing LangGraph. The application
session is the checkpoint between requests; it is not a LangGraph checkpointer.
Reset or server restart discards sessions. Review submission marks the session
in review. A reviewed session can be converted into an immutable collection document draft;
conversion creates the first revision, preserves source/interview provenance and inherits
the originating source access. The session becomes completed and does not publish the document.
Draft generation does not overwrite an existing draft. If
answers or assessments change after generation, a user must review and save the
draft again before submission. A session can be cancelled without deleting its
record or draft.
Sessions and their drafts inherit access to the originating ingestion job and
its current and original source scopes; no independent session grants exist.
## Evaluation slice status
Both demo runtimes support immutable workspace evaluation dataset versions.
Editing appends a new snapshot with an expected-version check; previous versions
remain inspectable and existing versions are never overwritten. Every run
requires an explicit dataset ID and version and stores that exact version.
Strategy comparisons run lexical, vector and hybrid against the same selected
version and top K. Run history retains per-case and arithmetic-mean aggregate
metrics. An optional harmonic mean can combine selected non-null metrics within
each run; comparison is limited to the same dataset version and top K.

Datasets and runs require workspace permission management access, but every case
is constrained to the authenticated current user; organisation membership does
not authorize selecting another principal. Dataset creation and updates validate
expected document, chunk and revision identifiers against one batched
current-access snapshot of the active searchable corpus. Cases use non-auditing
retrieval preview, and runs audit the initiating user rather than a synthetic or
impersonated principal. Inspection of stored dataset versions and runs is
validated against historical authorised references instead: a reference stays
inspectable while its document remains accessible to the caller and its
publication remains retained (published or superseded and indexed), so a
replacement publication does not revoke existing evaluation history. Running a
stored dataset executes retrieval against the current corpus — superseded label
revisions surface as `unexpected-revision` failures rather than hiding the
dataset. Actual permission loss (grant revocation or expiry, connector share
revocation, archived publications) still withholds affected history or results
without identifying which resource is restricted.

Metric definitions are explicit and deterministic: Precision@k divides unique
relevant retrieved targets by fixed k; Recall@k divides those targets by all
positive labels; Hit Rate@k is one when any target is retrieved; MRR is the
reciprocal rank of the first relevant target; nDCG@k uses gain
`(2^relevance - 1) / log2(rank + 1)` normalized by the ideal ranking. A
document-level label is credited once even when multiple chunks match; a
chunk-level label must match its exact chunk. Empty positive-relevance sets
yield null metrics. Aggregate values are arithmetic means over non-null
per-case metrics. The harmonic mean is not reported if fewer than two metrics
are selected or any selected value is null; if a selected value is zero, the
result is zero.

These are annotated retrieval metrics that can be used alongside RAGAS-based
workflows; Precision@k and Recall@k are not asserted to equal RAGAS
`context_precision` or `context_recall`. No generated answer, faithfulness or
answer-relevancy judgement is available in this retrieval-only evaluation, and
no live model-based RAGAS evaluation is performed. Returned content is never
included in evaluation results. All three retrieval strategies use deterministic
local scoring; vector and hybrid use the simulated embedding.
## Demo concurrency boundary
Agent, collection, document, note, source preview, synchronization and snapshot
requests are serialized within each workspace and
may run concurrently across workspaces. Authentication, identity, permission,
workspace administration, source/connector management and scenario reset/load requests are exclusive and
wait for prior scoped requests; later scoped requests wait for them. The
in-memory adapter still serializes its atomic state mutations. Future ingestion
and refinement do not hold a request scope during their workflow execution. Ingestion uses short transitions and revalidates the session, source and snapshot
authorization, and runtime generation before committing, including after reset
or cancellation. Refinery prepares and commits under short workspace scopes,
executes its workflow outside the scope, and reauthenticates and reauthorizes
before an atomic commit. Reset, revocation, expired sessions, source permission
changes and concurrent session changes prevent a stale commit.
## Acceptance
Import synthetic Confluence source, identify missing timeout rationale, interview developer, publish approved document, retrieve it in Lambda Insights; restricted user cannot search or cite it. Revision and provenance visible. No external service required.

## M2 interim completion checklist
- [x] M2-001: Preserve the prior indexed publication while a later revision is edited or reviewed.
- [x] M2-002: Track indexing separately, retain the prior index after deterministic failure and support retry.
- [x] M2-003: Revalidate permission snapshots, source provenance, publication state and exact citation chunks before returning retrieval results; cover grant-expiry, connector-revocation and organisation-policy races.
- [x] M2-004: Run evaluations as the current principal, validate protected labels and revalidate stored records.
- [x] M2-005: Use fixed-k metrics, deduplicate document credit and cover edge cases with hand-calculated tests.
- [x] M2-006: Add collection/tag filters, evidence availability and authorized diagnostics, exact citation retrieval and optional deterministic reranking.
- [x] M2-007: Recheck reviewer eligibility at publication, preserve and invalidate stale approvals, and require a fresh approval from another eligible reviewer; cover membership removal, account suspension, grant revocation and expiry in mock and simulated HTTP tests.
- [x] M2-008: Add stable synthetic Confluence page/page-tree resources and verify explicit scope plus end-to-end source revocation in both runtime modes.
- [x] M2-009: Add immutable dataset versions and inspection, explicitly version-pinned run history, strategy comparison, metric summaries, and documented retrieval-only RAGAS compatibility boundaries.
- [x] M2-010: Add freshness, permission-aware seeded graph exploration and navigation walkthroughs for the remaining flagship demo journeys.
- [x] M2-F01: Rerun or fail retrieval closed when the diagnostic candidate set changes mid-search, including grant expiry without an access-revision change; diagnostics, ranking metadata and citations reflect the final authorised set.
- [x] M2-F02: Resolve exact historical published-revision citations subject to retention and current authorisation; never redirect to newer revisions or expose drafts; cover replacement, revocation, archiving, expiry and cross-workspace denial.
- [x] M2-F03: Keep evaluation datasets and runs inspectable through historical authorised references after replacement publications while failing closed on actual permission loss.
- [x] M2-F04: Validate the reviewer's complete originating provenance (identity, membership, permissions, Refinery session, ingestion job, source, connector scope, shares and organisation policy) at publication time, invalidating approvals while preserving history.
- [x] M2-F05: Extend the Knowledge overview with deterministic source-aware freshness (snapshots, syncs, publication time, review interval, drafts, indexing) and a path to refine newer source material.
- [x] M2-F06: Rename retrieval evidence reporting to evidence availability; semantic sufficiency is deferred to the M3 Knowledge Assistant.
- [x] M2-F07: Final acceptance evidence recorded on the pull request.
- [x] M2-R11: Combine originating provenance grant deadlines into publication-time reviewer and publisher proofs and enforce them atomically at transaction commit.
- [x] M2-R12: Compare freshness per stable source resource identifier using persisted sync membership; report changed, added and removed resources.
- [x] M2-R13: Read freshness snapshots through the existing source authorisation service; revalidate the authorised source and snapshot set, access revisions and grant expiry after asynchronous computation; rerun or fail closed without exposing inaccessible snapshot metadata.
- [ ] Run required Linux and Windows hosted CI and obtain independent final approval.

M2-001 through M2-010, the close-out findings M2-F01 through M2-F06 and the
residual hardening findings M2-R11 through M2-R13 are complete locally in both
runtime modes. Hosted Linux/Windows CI evidence and independent final approval
remain outstanding before merge.


## Deferred design — taxonomy, ontology and knowledge graph governance (2026-11-29)

Status: recorded for reconsideration during M6 MongoDB integration planning; not an implementation commitment or a change to M3–M5 acceptance gates. Full GraphRAG remains backlog until explicitly approved. The seeded Graph Explorer remains a demo only.

Separate four capabilities: taxonomy (controlled vocabulary and hierarchical classification), ontology (versioned entity types, relationship types, properties and constraints), knowledge graph (evidence-backed instances), and GraphRAG (connected evidence retrieval). Retain MongoDB-native direction; no Neo4j dependency is approved.

Candidate scope for the integration review:
- Workspace-scoped taxonomy manager and versioned ontology registry; reusable software engineering, AWS infrastructure, enterprise knowledge and incident-management templates. Define ownership, review/publish permissions and compatibility/migration policy.
- AI-assisted ontology proposals with domain-expert approval; ingestion must not silently extend a published ontology. Knowledge Refinery interviews may clarify missing relationships and conflicting claims.
- Ontology-aware extraction, schema validation, canonical entity resolution, duplicate/conflict review, and explicit distinction between source assertions, interview evidence and inferred facts.
- Store graph nodes/edges with stable identifiers, ontology version, source snapshot, published revision/chunk or supporting passage, evidence type, review status and timestamps. Preserve multiple supporting sources and conflicting assertions; do not treat extraction confidence as verification.
- Enforce existing workspace, document, source and connector provenance permissions on every traversed node, edge and returned evidence path. Prevent leakage through counts, intermediate nodes, caches and inferred facts; revalidate before returning. Handle revocation, expiry, supersession, archive and reindexing consistently with existing publication rules.
- Evaluate MongoDB collections, indexes, bounded $graphLookup/application traversal, transactional publication/index activation, idempotent ingestion and invalidation. Establish depth/fanout/time budgets, tenant isolation and failure behavior before selecting physical schemas.
- Compare lexical/vector/hybrid baseline with graph-assisted retrieval and evidence fusion/reranking. Preserve exact source citations and abstention; graph paths are evidence, not proof of model reasoning.
- Candidate UI: taxonomy manager, ontology registry/templates, extraction review, permission-aware graph explorer and provenance inspection. Later candidates: ontology assistant, rule inference, graph quality dashboard and ontology migration tooling.
- Evaluation: entity precision/recall, relationship accuracy, ontology compliance, entity resolution, path relevance, multi-hop answer accuracy, provenance coverage, permission leakage tests, latency and cost. Compare against identical versioned datasets and authorized corpus; require zero unauthorized disclosures.

M6 review deliverable: decide scope and sequencing, document schema/index/traversal tradeoffs, migration and security design, benchmark criteria and acceptance tests before implementation. Do not expand current milestones or introduce a graph database without a separate decision.

Design input: [DataMuscle video](https://www.youtube.com/watch?v=1oyvw3300qE) and its [Neo4j source article](https://neo4j.com/blog/knowledge-graph/taxonomy-vs-ontology-vs-knowledge-graph/). Property graphs are one representation; RDF is also valid, and performance/quality benefits require measurement.

For GitHub source management and current acceptance evidence, see [M6.9e](../docs/milestone-6/m6.09e-github-management-live-acceptance.md).
