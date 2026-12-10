# ADR 009 — Governed Knowledge Publication Review Authority

## Status
**Accepted with mandatory implementation conditions — 2026-12-10.**

The owner confirmed prior approval of the architecture direction in the ADR-009-AC acceptance assignment. The independent review disposition is **Accepted with mandatory implementation conditions** for the deterministic M6.10e-R02 architecture. Runtime correctness and actual provider compatibility require separate acceptance. [Independent architecture review](009-independent-architecture-review.md) · [Issue #90](https://github.com/thepembeweb/agentcontext/issues/90)

| Reviewed item | Identity |
| --- | --- |
| Main baseline and PR #91 merge | `fe771b3c9fa54fa932938919e2b5fb4b15e799fa` |
| PR #91 head | `beb4a737a9b62c93d826fab0feea715e9694229d` |
| Original reviewed ADR blob | `15f49fa5c418755adb6744d4c15a971116e29a53` |

[Architecture PR #91](https://github.com/thepembeweb/agentcontext/pull/91)

## Context
PR #87 merged under restricted-scope owner acceptance at `841e9992e0660b6f13bafe807841c3b0b3723822`. M6.10e-R01 reproduces a genuine independent review conflict on both deterministic secret providers: the Independent enrollment owner may acquire and author knowledge but cannot approve their own revision under the effective independent-review policy. A second workspace owner lacks the applicable originating source authorization. Approval, publication, indexing and the positive published citation journey remain open. Existing denial behavior is correct under ADR 005 and spec 12. Signed acquisition is evidence of observation, not evidence that another principal is entitled to receive content.

## Decision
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

## Mandatory implementation conditions

All requirements in findings ADR-009-AC-01 through ADR-009-AC-09 apply to R02. [Complete independent review and required resolutions](009-independent-architecture-review.md#findings-and-mandatory-resolutions)

- **ADR-009-AC-01 — Issuer authority and content entitlement.** Define who can request, issue and revoke the local review authorization, and independently verify the reviewer's current entitlement to every protected input presented for review, including historic versions, extracts and metadata. Verify that any provider or organisation distribution authority covers the exact content, audience and purpose under upstream restrictions. Missing, ambiguous, stale or withdrawn evidence requires denial and leaves the proposal pending.
- **ADR-009-AC-02 — Independent review and separate authority.** Use the canonical ADR 005 lifecycle and require an eligible named reviewer distinct from the immutable revision author. Enforce active identity and membership, inherited read and publication permissions, the effective organisation override and current full provenance, including the active original connector binding and selected scope. Revalidate the reviewer as their own principal and independently authorize the publisher. This review authorization grants no connector execution, sync, source browsing, credential use or delegation.
- **ADR-009-AC-03 — Exact binding, deny precedence and isolation.** Resolve the organisation, workspace, collection, document, proposal, immutable revision, author and complete original source and snapshot lineage from trusted records. Bind issuer, reviewer, purpose, entitlement identity, validity and revocation. Verify original provider scope, page version and digest. Deny changed or out-of-scope proposals and honor all applicable explicit denies at every review entry point, including metadata and decision responses. Ordinary disclosure paths keep their existing authorization.
- **ADR-009-AC-04 — Revalidation and atomicity.** Fence issuance, approval and publication against exact state and current policy, provenance and applicable entitlement versions. Use the trusted clock and earliest applicable expiry at commit, and recheck before protected disclosure. Atomically audit each state transition without storing protected content or secrets. Preserve and invalidate ineligible unpublished approvals, return the proposal to awaiting review and require a new eligible approval. Verify expiry, revocation and concurrent changes, as well as safe retries and lost acknowledgements.
- **ADR-009-AC-05 — Indexing and consumer authority.** Enforce current distribution and provenance authorization when staging, activating or retrying an index. Keep prior eligible search results available when replacement indexing fails. Require each consumer's own current authorization for search, exact or retained citations and derived disclosures. Filter before ranking and recheck before disclosure. Withhold results after access withdrawal while retaining immutable evidence.
- **ADR-009-AC-06 — Retained upstream freshness.** Preserve the signed acquisition evidence and local withdrawal rules. Keep affected live review disclosure, publication, distribution and retained citations disabled pending independently verified upstream freshness for the exact site, account, scope, page and eligible audience. The freshness disposition must define when to reobserve upstream facts and when to withhold material after missing, ambiguous, stale or denied results.
- **ADR-009-AC-07 — Both deterministic providers.** Exercise the complete positive acquisition-to-citation journey using synthetic upstream-compatible entitlement evidence through the canonical services on both configured secret providers. Cover negative, revocation, expiry and race cases, reviewer-only and unauthorized consumers, issuer ineligibility, non-delegation, isolation, and existing Managed, Independent, Jira, GitHub and Knowledge regressions. Record exact-candidate per-provider discovery and results under ENG-001.
- **ADR-009-AC-08 — Scope and complexity.** Reuse canonical contracts, policy, provenance, publication, audit and transaction mechanisms. Add persistence only if required to represent durable issuance, revocation and binding across restarts. Preserve published migrations through 013. Confine the new decision to protected Confluence proposal review.
- **ADR-009-AC-09 — Commencement and acceptance gates.** Retain independent exact-candidate runtime review and separate owner integration approval. Preserve all applicable M6.10f, M6.12 and M7 prerequisites, open security findings and controlled live gates.

## Alternatives
- Self-approval under required independent review: rejected; violates separation of duties.
- General connector credential delegation or unrestricted connector access: rejected; unnecessary and broader than the review purpose.
- Exact-revision review with independently established content entitlement is accepted subject to the mandatory conditions above.
- Leave protected publication unavailable: safe fallback whenever that basis is unavailable.

## Delivery and gates
M6.10e-R02 may commence once this documentation-only acceptance amendment is integrated into main, following restricted-scope PR #87 integration. M6.10e-002 remains open until independent positive and negative deterministic runtime acceptance on both configured secret providers. M6.10f retains the roadmap's accepted predecessor requirements.

Retained upstream permission freshness, actual Atlassian and selected-secret-provider compatibility, physical isolation, explicit controlled live approval, applicable unresolved security findings, M6.12 and M7 prerequisites remain mandatory. Keep affected live review disclosure, publication, distribution and retained citations disabled pending applicable gate acceptance. R02 is limited to deterministic implementation and validation with no actual provider operations or production publication. Standard ENG-001 applies. ENG-002 activation is a separate decision.

## Related
[ADR 005](005-knowledge-publication-approval.md) · [Connector modes](../../specs/12-connector-access-modes.md) · [M6.10e-R01](../milestone-6/m6.10e-authorized-confluence-reads.md) · [Restricted acceptance](https://github.com/thepembeweb/agentcontext/pull/87#issuecomment-7577506468)
