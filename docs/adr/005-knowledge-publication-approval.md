# Knowledge publication approval policy

## Status
Approved direction. Policy configuration and the document review and publication
lifecycle are implemented in both demo modes.

## Decision
Knowledge publication uses a knowledge-specific approval lifecycle, not the
general-purpose governance framework planned for Milestone 4.

Each knowledge workspace stores its configured publication policy independently
of `connectorAccessMode`. Managed workspaces initially require an independent
reviewer; independent workspaces initially permit an authorised workspace owner
to approve their own revision. Connector mode only selects the initial default:
changing it must not silently change the configured publication policy.

Workspace owners may configure the policy. An organisation-level
`requireIndependentReview` restriction, configurable only by organisation
owners and initially false, overrides the workspace setting when enabled without
changing the stored workspace setting. The interface displays both configured
and effective policies.

An approval is bound to an exact immutable revision. Reviewers require current
resource-scoped publication permission, including applicable explicit denies.
Under independent review the reviewer must differ from the revision author.
Self-approval requires both the effective self-approval policy and active
workspace owner status; it never bypasses publication permission. A single
member does not relax these rules.

Revalidate the effective policy and reviewer eligibility when approving and
publishing. Publication-time reviewer revalidation covers the reviewer's full
originating knowledge provenance: an active user account, active workspace
membership, collection and document permissions, publication permission,
source-note restrictions and — for Refinery-derived documents — the Refinery
session, its original ingestion job, the original source selection and
snapshots, the connector resource scope, current workspace shares and the
organisation connector policy, reusing the same provenance authorisation used
for retrieval. Grant expiry is handled through proof validity deadlines:
expiring grants anywhere in the originating provenance chain contribute their
deadlines to the combined reviewer and publisher proofs, which the store
enforces atomically when the publication transaction commits. Policy changes
are fenced through access revisions. When policy tightening or a
reviewer becoming ineligible invalidates
an unpublished approval, preserve and invalidate the approval, return the
revision to awaiting review, and require a new eligible approval. Later policy
relaxation does not reinstate it. Existing publications are not automatically
unpublished. Editing creates a new revision requiring its own approval.

Audit policy changes, approvals, invalidations, reapprovals and publications
without recording source content. Approval audit data includes reviewer, author,
policy, revision ID and whether it was self-approval. Apply equivalent rules in
browser mock and simulated modes with atomic state changes and authorization
revalidation.

Publication does not independently verify claims or grant access to restricted
sources. Indexing has an explicit per-publication state separate from review and
document lifecycle. The document's latest published revision is distinct from
its active searchable revision. A replacement becomes searchable only after
deterministic local indexing succeeds; a failed replacement leaves the prior
authorized indexed revision active and can be retried. The mock adapter supports
a deterministic failure schedule; no external indexing service is used. Source
restrictions and provenance must continue to apply to derived revisions and
publications.

## Connector migration
Use the approved [connector access modes](../../specs/12-connector-access-modes.md)
architecture. Existing workspaces with local connector bindings migrate to
independent mode subject to organisation policy; others default to managed.
Preserve workspace identifiers and memberships. Until controlled migration is
implemented, reject mode changes that have incompatible active bindings.

## Consequences
Some single-owner workspaces require another authorised reviewer before they can
publish. Effective policy must be checked again after access or policy changes;
an earlier successful approval alone is insufficient. The organisation
restriction is deliberately narrow and does not implement the M4 policy engine.

The organisation restriction and its audit are persisted with identity state.
Workspace configuration and publication records are ephemeral like other
workspace data. Setting a policy does not itself create, approve or publish a
revision. Refinery handoff creates an unpublished document draft; approval and
publication remain separate from indexing and search activation.
