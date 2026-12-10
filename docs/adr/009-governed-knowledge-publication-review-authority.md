# ADR 009 — Governed Knowledge Publication Review Authority

## Status
Proposed for owner and independent architecture review, 2026-12-10. Not an accepted authorization change. Implementation of M6.10e-R02 waits for approval of this decision. [Issue #90](https://github.com/thepembeweb/agentcontext/issues/90).

## Context
PR #87 merged under restricted-scope owner acceptance at `841e9992e0660b6f13bafe807841c3b0b3723822`. M6.10e-R01 reproduces a genuine independent review conflict on both deterministic secret providers: the Independent enrollment owner may acquire and author knowledge but cannot approve their own revision under the effective independent-review policy. A second workspace owner lacks the applicable originating source authorization. Approval, publication, indexing and the positive published citation journey remain open. Existing denial behavior is correct under ADR 005 and spec 12. Signed acquisition is evidence of observation, not evidence that another principal is entitled to receive content.

## Proposed decision
Introduce an explicit, narrowly scoped publication-review authorization for a named eligible reviewer and one immutable protected Confluence proposal. Separate review eligibility from connector invocation and consumer distribution. Preserve the existing canonical knowledge-specific approval lifecycle; do not add a parallel approval engine.

A review authorization is an additional restriction on a legitimate content entitlement, not an independent grant of upstream access. Before the reviewer can see any source-derived text or metadata, establish independently verifiable current entitlement for the exact content, or an explicit provider/organisation-authorized distribution basis compatible with all applicable upstream restrictions. An enrollment owner's local consent, ownership, a prior acquisition signature or workspace role alone is insufficient. If a supported basis cannot be established, retain denial and leave the proposal pending. Do not presume that an owner can redistribute restricted material. Deterministic tests may model the entitlement explicitly; they cannot establish real provider compatibility.

The reviewer must be distinct from the revision author and have current active membership, applicable document/collection/publication permissions, the named review authorization and all relevant upstream/provenance restrictions. Explicit denies prevail. Review authorization neither delegates credentials nor permits connector execution, new acquisition, arbitrary source browsing, general search, other revisions, or consumer access. The publisher must independently meet existing requirements. Any published consumer must separately satisfy current distribution and provenance policy. No automatic declassification.

## Conceptual lifecycle
1. Author creates the normal immutable publication proposal.
2. An eligible authority explicitly requests a named independent reviewer and exact revision scope; validate local policy, provenance, and a separately established upstream-compatible content entitlement before granting review access.
3. Reviewer sees only the permitted review projection and records approval or rejection through the canonical lifecycle.
4. Revalidate reviewer and publisher eligibility, exact proposal, content entitlement, source provenance, current policy, expiry and revocation at the applicable approval/publication transaction boundaries. Preserve the audit history and invalidate ineligible approvals as ADR 005 requires.
5. Index through the ordinary publication lifecycle. Retrieval and citation disclosure independently enforce the existing consumer authorization and applicable upstream freshness/distribution requirements. Review approval alone does not authorize indexing for an ineligible audience.

## Invariants and evidence
Bind the decision to organisation, workspace, proposal and immutable document revision, exact originating source/snapshot provenance, named reviewer, author, issuer, purpose, validity and revocation status. Determine canonical contract and persistence design during implementation; reuse existing scoped policy/proof mechanisms where possible. Preserve atomic policy and authorization fencing and audit decisions without recording protected content or secrets. Deny ambiguous or missing evidence, stale or revoked authorization, changed proposal, cross-workspace access and self-approval. No changes to personal credential custody or connector execution authority. No new background delegation.

Test the positive deterministic acquisition-to-proposal-to-independent-approval-to-publication-to-index-to-authorized-citation journey with an explicitly modeled upstream-compatible entitlement; test both deterministic secret providers. Verify denial for an ineligible reviewer, author self-approval under independent policy, revoked/expired review authorization, changed revision, provenance mismatch, explicit deny, unauthorized consumer and cross-workspace access. Verify review authority grants no connector execution or ordinary retrieval. Existing Managed and Independent governance and other provider regressions remain required. Determine whether new persistence is actually necessary; never modify published migration definitions.

## Alternatives
- Self-approval under required independent review: rejected; violates separation of duties.
- General connector credential delegation or unrestricted connector access: rejected; unnecessary and broader than the review purpose.
- Exact-revision review with independently established content entitlement: proposed; preserves least privilege, but requires evidence of a legitimate upstream-compatible basis.
- Leave protected publication unavailable: safe fallback whenever that basis is unavailable.

## Delivery and gates
M6.10e-R02 follows restricted-scope PR #87 integration and this decision's approval. M6.10e-002 remains open until independent positive and negative deterministic acceptance. M6.10f retains the roadmap's accepted predecessor requirements. Retained upstream permission freshness, actual provider and selected-secret-provider compatibility, physical isolation, explicit controlled live approval, other unresolved security findings, M6.12 and M7 prerequisites remain mandatory. Keep affected live publication, distribution and retained citations disabled pending applicable gate acceptance. No actual provider calls or production publication authorized. ENG-002 activation is separate; follow standard ENG-001 unless validly activated for the package. No runtime changes are authorized by this proposal alone.

## Related
[ADR 005](005-knowledge-publication-approval.md) · [Connector modes](../../specs/12-connector-access-modes.md) · [M6.10e-R01](../milestone-6/m6.10e-authorized-confluence-reads.md) · [Restricted acceptance](https://github.com/thepembeweb/agentcontext/pull/87#issuecomment-7577506468)
