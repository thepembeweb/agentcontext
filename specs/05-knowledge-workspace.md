# Knowledge workspace and RAG specification
## Data model
Workspace, collection, document, revision, quick note, source, connector, ingestion job, claim, evidence, refinement session, publication, chunk, retrieval result and evaluation run. Knowledge resources are workspace-scoped; connectors may be organisation-owned or workspace-owned. Collections are user-authored/imported full Markdown documents; Quick Notes lightweight tagged entries. Sources: collections, notes, Confluence, Jira, Git repos. Connectors separate credentials/configuration from source selection; one connector can support multiple sources. Managed and Independent modes; provider-supported PATs only, secrets server-side only.
## Lifecycle
Create/import -> snapshot source -> parse and extract claims -> detect gaps/conflicts -> adaptive interview -> synthesize focused Markdown -> review -> approve/publish immutable revision -> index -> retrieve. Preserve original source locator, revision, timestamp and evidence type (source, interview, inferred); distinguish verified facts from claims. Contradictions unresolved until reviewed. User can edit, reject, or answer questions; draft not retrievable by default. Source sync creates new revision, not silent overwrite. Deletion/revocation invalidates index access.
The approved publication policy and invalidation rules are recorded in
[ADR 005](../docs/adr/005-knowledge-publication-approval.md); implementation is pending.
## Retrieval
Knowledge Access service accepts authenticated principal and authorised workspace scope; filter before retrieval and verify results before returning. Hybrid lexical/vector retrieval, configurable chunking, contextual enrichment, reranking, top-k and evidence sufficiency. Simulated retrieval deterministic; production Atlas Search/Vector Search and embedding provider later. Cite published revision/chunk and preserve original provenance. Abstain if evidence insufficient. Treat retrieved content as untrusted data, not instructions. GraphRAG demo seeded entities/relationships with provenance; real ontology definition, extraction, entity resolution and graph indexing deferred.
## UI
Workspace switcher, collections list/editor/version history, Quick Notes tags, source setup and sync status, refinery interview/review, publication queue, search results with citations, evaluation dashboard, graph explorer. Empty/loading/error/denied states. Markdown sanitisation and safe links.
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
image alt text without fetching remote images. Review, publication, indexing, retrieval and the other
knowledge capabilities described here remain future slices. Demo knowledge state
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
Sync is started explicitly after creating the source. Demo records are in-memory
and reset discards snapshots and jobs. Queued jobs can be explicitly run,
cancelled, or retried. Deterministic extraction produces unverified candidate
claims and snapshot-linked excerpts, entities, potential conflicts, gaps and
questions; it never publishes content. Retrying source import failures repeats
synchronization against the current selection and returns the resulting new
job. No real PAT, secret storage or external connector integration exists.
These existing simulated connectors are workspace-owned. Managed/Independent
mode enforcement, organisation-owned connectors and explicit shares described in
[connector access modes](12-connector-access-modes.md) are not yet implemented.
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
in review but does not create a collection document or publish it. Publication
is a later slice. Draft generation does not overwrite an existing draft. If
answers or assessments change after generation, a user must review and save the
draft again before submission. A session can be cancelled without deleting its
record or draft.
Sessions and their drafts inherit access to the originating ingestion job and
its current and original source scopes; no independent session grants exist.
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
