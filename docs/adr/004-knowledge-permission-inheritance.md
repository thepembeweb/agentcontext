# Knowledge Permission Inheritance

## Status

Milestone 2 collections/documents slice; retrieval is not yet implemented.

## Decision

Reuse the Milestone 1 policy. A knowledge document is evaluated against both its
collection and its own resource grants for the requested action. Active explicit
denies at either scope override role permissions and allows at either scope.
Otherwise, a matching allow at either scope or the workspace role permits the
action. Expired grants are ignored; malformed matching expiry fails closed.
Administrative actions remain outside resource-grant authority.

Active identity, organisation isolation, active membership, knowledge workspace
type and workspace status remain mandatory. Organisation ownership alone does
not confer resource access. Document authorisation requires its collection
scope: the application must load the document and its collection from trusted
storage and verify their relationship and workspace before invoking the policy.
A missing or cross-workspace collection scope is denied. Client-supplied parent
identifiers must not be used as proof of that relationship.

Direct denials use the existing audited `require` path; permission-aware list
and retrieval filtering use non-auditing evaluation. Retrieval must filter
before candidate selection, revalidate before returning, and avoid exposing
restricted results through counts, citations, provenance or diagnostics.
Batch filtering loads one permission snapshot and rejects a concurrent access
revision change. Callers must evaluate again before returning protected data,
including with a fresh clock: grants may expire without a revision change.

## Implementation boundary

Grant administration and document services resolve collection, document and
quick-note targets from the shared knowledge directory, including the document's parent.
Creating a document requires workspace `knowledge:create` and collection
`knowledge:update`; the latter prevents collection denies from being bypassed.
Reads apply inherited `knowledge:read`; edits and archives use the matching
`knowledge:update` and `knowledge:delete` resource checks. Writes compare
the access revision and stored snapshot while committing their audit events.
List operations use non-auditing batch filtering and repeat it before return.
For writes, the policy supplies a revision, evaluation time and exclusive
expiry deadline. A role-baseline allow has no grant deadline; grant-only
authorization lasts until the latest applicable allow expires, or indefinitely
when an applicable allow has no expiry. Explicit denies still take precedence.
The transaction checks the revision and the injected clock inside the write
lock immediately before mutation; invalid time, clock rollback and expiry fail
closed. This prevents a write queued before expiry from committing afterward.
Future adapters must implement the same check atomically at commit and share the
trusted clock and policy snapshot; a pre-transaction check is insufficient.

Promotion copies a saved, active quick note into an unpublished draft and records
the note ID and version on the document. Every document action additionally
requires current `knowledge:read` access to that source note. A note deny
therefore overrides document and collection allows, including for revisions and
permission previews. Changes to source-note grants apply to existing promoted
drafts; archiving the note does not remove its access restrictions. The source
scope is resolved from trusted storage, not client input. The commit combines
the note-read and collection authorization deadlines and checks the note
snapshot and access revision atomically. Note update and archive also require
read access because their responses contain note content. Future retrieval must
apply the same source-aware check before exposing content, citations or metadata.

The copied draft revision is immutable, but note versions themselves are not
stored as immutable history. The ID and version are a source reference, not a
complete independently recoverable provenance snapshot.

Source reads additionally require current read permission on every selected
collection, note or connector; a source allow cannot override a related-resource
deny. Source writes combine the source action, source read and related-resource
read proofs, and atomically recheck authorization and linked resources. Lists
filter without auditing; direct denials are audited. Administrative permission
previews evaluate related read restrictions for the target principal. Connectors
have independent read and update grants and do not imply source access. A
disabled connector remains readable for existing source metadata but cannot be
selected for new or updated sources.

Source previews and snapshot histories filter collection documents using their
current document, collection and source-note permissions. Historical snapshots
also require access to their original note, document or connector, even after
the source selection changes. Snapshot creation, queued job, source status and
audit event commit atomically against the source, referenced resources and
unexpired authorization proof. Ingestion jobs also retain their original
selection, including failed jobs without snapshots. Job reads and outputs
require access to the current source, original selection and every original
snapshot resource. Execution reauthenticates and reauthorizes at short
transitions, commits output only with a fresh proof, and fences reset,
revocation and cancellation. Outputs are unverified and never auto-published.

Refinement sessions, answers, evidence and drafts inherit the originating
ingestion job's access checks. Every direct read and write requires current
access to its source, original selection and snapshots; session listings filter
through accessible jobs. Writes also require source update permission and
recheck the access proof, source, job and snapshot state atomically. Session
content is shared with principals who can read the entire originating job;
there is no separate per-session grant. Refinement state is ephemeral.
Workflow execution occurs outside the workspace queue. Before committing,
the runtime checks its generation and reauthenticates the initiating session;
the transaction checks current authorization, source state and session version.
An authorized human can assess claims, gaps and conflicts with a recorded
rationale and evidence references. Claim verification additionally requires
`knowledge:publish` on the originating knowledge source, including its
resource-specific denies; it does not publish a document or independently verify
external evidence.

For knowledge resources, members may evaluate only their own decisions if the
resource is readable; previews of other users still require permission
management. The decision's validity is capped by grant expiry, read access and
a short server lease. The interface polls and disables controls while checking
or after the lease expires, then rechecks before every write. Policy changes in
another session cannot instantaneously remove an already displayed allow: the
next poll observes them, and server-side authorization remains authoritative.
When a poll confirms loss of read or workspace access, the interface unmounts
protected content, cancels and removes knowledge queries, and refreshes the
workspace list. Returning to the workspace requires an explicit retry and fresh
reads. Other request failures remain visible rather than being treated as
confirmed access loss.

Retrieval is not yet implemented. This is not a production security certification.
