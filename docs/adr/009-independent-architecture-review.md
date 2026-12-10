# ADR-009-AC Independent Architecture Review

**Disposition — Accepted with mandatory implementation conditions.** ADR 009 is suitable for deterministic M6.10e-R02. A named reviewer may receive an exact protected proposal through the canonical publication lifecycle when both the local review authorization and an independently established content entitlement are current. Without both, the proposal stays pending. This disposition covers the architecture. Runtime acceptance requires a separate independent review of the implementation and its evidence. [ADR 009, proposed decision and lifecycle][adr9-decision] · [Tracking issue #90][issue90]

## Reviewed identity

| Item | Verified identity |
| --- | --- |
| Repository and review date | `thepembeweb/agentcontext`, 2026-12-10 |
| ADR | ADR 009 — Governed Knowledge Publication Review Authority, `docs/adr/009-governed-knowledge-publication-review-authority.md` |
| Reviewed main baseline and PR #91 merge | [`fe771b3c9fa54fa932938919e2b5fb4b15e799fa`][baseline] |
| Architecture PR #91 head | [`beb4a737a9b62c93d826fab0feea715e9694229d`][proposal-head] |
| PR #91 base and restricted-scope PR #87 integration | [`841e9992e0660b6f13bafe807841c3b0b3723822`][predecessor] |
| ADR Git blob at both PR head and merged baseline | `15f49fa5c418755adb6744d4c15a971116e29a53` |

PR #91 added the proposed ADR and a roadmap row. The assignment states that the owner approved the architecture direction. GitHub showed a merged proposal with no submitted PR reviews, and issue #90 was open. This record is Codex's independent architecture assessment. It carries no GitHub approval event or attestation on another reviewer's behalf. The assessment used the pinned Git objects and the recorded R01 evidence. Runtime tests were outside this review. [Architecture PR #91][pr91] · [Issue #90][issue90] · [Restricted PR #87 acceptance][pr87-decision]

## Findings and mandatory resolutions

### ADR-009-AC-01 — High — Issuer authority and exact content entitlement

The proposed requirement for independent entitlement is sound. Before implementing issuance, define who may request, issue and revoke the local review authorization, and which trusted authority can establish and withdraw the separate entitlement. A local issuer's approval, workspace role, enrollment ownership and acquisition signature are insufficient evidence. Verify the named reviewer's entitlement to every protected input represented in the exact revision or permitted projection, including historical versions, extracts and protected metadata. An organization-authorized distribution policy is admissible only when supported by verifiable authority and compatible with applicable upstream content, audience and purpose restrictions. Missing, stale, ambiguous or withdrawn evidence denies disclosure and leaves review pending. [ADR 009, proposed decision][adr9-decision] · [Connector modes, security and provenance][connector-policy] · [R01, retained provenance and freshness][r01-freshness]

### ADR-009-AC-02 — High — Separate authority and ADR 005 compatibility

The existing review load and publication-time check use ordinary document and originating-source authorization. Independent Confluence inventory and authority are bound to the enrollment owner's session and identity. Reuse the canonical proposal and approval transitions and enforce active accounts and membership, inherited `knowledge:read` and `knowledge:publish`, the effective organization override, and all applicable source and connector restrictions. The reviewer for this protected path must differ from the immutable revision author regardless of workspace mode. ADR 005's existing behavior continues elsewhere. At both review and publication, resolve the reviewer as their own principal and use the exact review-purpose proof to establish their entitlement to the original material. Continue checking the full provenance chain, including the active original binding and selected scope. A publisher session or an enrollment owner's credential cannot act as the reviewer. The publisher must still qualify independently under existing publication rules. Connector invocation, sync, browsing and credential custody remain under their existing authorization. [ADR 005, policy and reviewer revalidation][adr5-policy] · [Publication service, reviewer and publisher checks][publication-approval] · [Protected Knowledge composition][confluence-authority] · [R01 publication fixture][r01-fixture]

### ADR-009-AC-03 — High — Immutable binding, deny precedence and isolation

Resolve organization, workspace, collection, document, proposal, revision, author, original ingestion/source scope and exact retained snapshot set from trusted records. Bind the authorization to those records, the named reviewer and issuer, review purpose, entitlement identity, validity and revocation. Include the original provider scope, page version and content digest in the provenance verification. A changed or replacement proposal, mismatched lineage, other workspace or tenant must fail closed. Apply active explicit denies at every applicable scope, including document, collection, source and connector policy, before allowing the review projection. Apply the review-purpose check to all entry points that expose the projection or record a decision, including queue metadata, detail, change requests and approval responses. Keep ordinary document, history, source, search and citation paths on their existing rules. Filter before returning titles, identifiers, counts, excerpts or provenance. [ADR 009, invariants][adr9-invariants] · [ADR 004, inherited and originating restrictions][adr4-inheritance] · [Governance, authorization and audit][iam] · [Canonical review routes][publication-transport] · [Retained Confluence seal verification][source-seal]

### ADR-009-AC-04 — High — Revocation, expiry and transaction consistency

Reuse the existing policy and dependency fencing for authorization issuance, approval and publication. Fence the exact proposal, revision, approval and applicable authorization and entitlement versions in the mutation transaction. Use the trusted clock inside the fence and the earliest applicable exclusive deadline across the actor, grants, review authorization, entitlement and provenance. Recheck immediately before returning protected data. Persist approval, invalidation, publication and the corresponding audit events atomically with their transitions. Revocation, expiry, loss of eligibility or policy tightening must prevent publication of the affected unpublished approval. Preserve its history, return the proposal to awaiting review through the canonical invalidation transition, and require a new eligible approval. Restoring access does not revive invalidated approval. Prove the ordering when a mutation races revocation, expiry without a revision bump, or proposal change. Verify retry and lost-acknowledgement behavior without duplicate effects or stale authorization. [ADR 005, invalidation][adr5-policy] · [ADR 004, transaction boundary][adr4-inheritance] · [Publication commit][mongo-review] · [Knowledge transaction and disclosure fences][knowledge-fence]

### ADR-009-AC-05 — High — Indexing and independent consumer authorization

Publication and search activation are separate transitions. Indexing must enforce current authorization for the exact published revision and its eligible audience when staging, activating or retrying an index. Keep existing distribution checks for any external processing. Preserve the last eligible searchable revision on failed replacement indexing. Search, exact and retained citations, and derived disclosure surfaces continue to require each consumer's own current Knowledge and provenance authorization, including distribution policy. Filter before ranking and recheck before disclosure. Review authority by itself conveys no search or citation eligibility, including after publication. Test that index retry cannot activate out-of-scope material, and that withdrawing consumer access hides the affected results and citations while retaining immutable evidence. [ADR 005, indexing and retained restrictions][adr5-index] · [Knowledge spec, retrieval and citation][knowledge-retrieval] · [Publication and retry indexing][publication-index] · [Production indexing distribution checks][index-distribution]

### ADR-009-AC-06 — High — Retained upstream permission freshness

R01 authenticates the observation against the original saved source revision and checks local withdrawal. Upstream-only ACL, page movement, app-access and grant changes can occur afterward. Preserve the signed provenance and current local restrictions. Before enabling affected live review disclosure, publication, distribution or retained citations, require an independently verified freshness disposition that names when to reobserve exact site, account, selected scope and page, how to verify effective entitlement and audience restrictions, and when missing, stale or ambiguous evidence withholds data. Local transaction fences can bound the validity of verified evidence. The external ACL is outside that transaction. R02 uses synthetic entitlement evidence and existing local custody boundaries. [Connector modes, provenance and revocation][connector-policy] · [R01, retained provenance and freshness][r01-freshness] · [ADR 009, delivery gates][adr9-gates]

### ADR-009-AC-07 — Medium — Deterministic acceptance is feasible on both providers

The existing durable HTTP test reaches a protected proposal with deterministic Atlassian responses and authenticates a distinct workspace owner. Extend that path using independently controlled synthetic entitlement evidence, the canonical services and deterministic clocks and IDs. Run the same acquisition, signed snapshot, ingestion, proposal, reviewer disclosure, approval, authorized publication, index and exact citation assertions with both local secret-provider configurations, Secrets Manager and MongoDB vault. Exercise separately entitled and unauthorized consumers and a reviewer with review authority alone. Cover the denial and race cases above, invalidation followed by fresh approval, issuer ineligibility, credential and connector non-delegation, tenant and workspace isolation, and Managed and Independent governance plus Jira, GitHub and Knowledge regressions. Record per-provider discovery and results on the exact candidate under standard ENG-001. PR #87's recorded 122 cases per provider establish the prior reproduction. R02 requires its own evidence. [R01 publication fixture][r01-fixture] · [Paired suite command][paired-suite] · [MongoDB fixture runner][mongo-fixture] · [PR #87 acceptance][pr87-decision] · [ENG-001, independent review][eng001]

### ADR-009-AC-08 — Medium — Scope and complexity

One purpose-limited authorization and one entitlement check are proportionate to the separation-of-duties problem. Reuse the canonical policy, provenance, publication, audit and transaction machinery. Use canonical contracts and add persistence only if existing records cannot represent durable issuance, revocation and binding across restarts. Keep published migrations through 013 immutable. Keep the new decision path confined to protected Confluence proposal review. The existing connector workload and ordinary retrieval remain separate. A parallel approval engine, general redistribution policy engine and background credential delegation are outside the accepted design. [ADR 009, invariants and alternatives][adr9-invariants] · [ADR 005, decision][adr5-policy] · [R01, migration impact][r01-migrations]

### ADR-009-AC-09 — Medium — Preserve commencement and integrated gates

The architecture fits the roadmap. M6.10e-002 remains open through independent positive and negative R02 runtime acceptance. M6.10f requires accepted M6.10d and M6.10e. Preserve M6.10e-003's live freshness gate, the formal M6.10d.3 review, M6.9e-P02-001–003 and other applicable findings, actual Atlassian and selected-secret-provider compatibility, protected physical isolation, controlled live approval, M6.12 and the applicable M7 pilot gates. Standard ENG-001 applies. ENG-002 activation is a separate decision. Implementation integration requires independent review of exact-candidate evidence and owner approval. [ADR 009, delivery gates][adr9-gates] · [Package roadmap and predecessors][m6-roadmap] · [Controlled pilot requirements][m7-roadmap] · [Issue #90][issue90] · [R01, open gates][r01-freshness]

## Evidence for the documentation-only acceptance PR

Record the owner decision with an attributable reference, the independent disposition and reviewer attribution, the baseline, PR head and ADR blob above, and all mandatory conditions by finding ID. Link that record from ADR 009, reconcile the roadmap's proposed status and reference issue #90. Record the scope as architecture acceptance for deterministic R02 and preserve separate runtime, integration and live acceptance. If the proposed authorization design changes substantively, obtain independent review of that revision before recording acceptance. The ADR remains Proposed until the existing commencement approval is durably recorded. [ADR 009 status][adr9-status] · [M6.10e-R02 roadmap entry][m6-roadmap] · [Issue #90][issue90]

[baseline]: https://github.com/thepembeweb/agentcontext/commit/fe771b3c9fa54fa932938919e2b5fb4b15e799fa
[proposal-head]: https://github.com/thepembeweb/agentcontext/commit/beb4a737a9b62c93d826fab0feea715e9694229d
[predecessor]: https://github.com/thepembeweb/agentcontext/commit/841e9992e0660b6f13bafe807841c3b0b3723822
[pr91]: https://github.com/thepembeweb/agentcontext/pull/91
[issue90]: https://github.com/thepembeweb/agentcontext/issues/90
[pr87-decision]: https://github.com/thepembeweb/agentcontext/pull/87#issuecomment-7577506468
[adr9-status]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/009-governed-knowledge-publication-review-authority.md#L1-L7
[adr9-decision]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/009-governed-knowledge-publication-review-authority.md#L9-L21
[adr9-invariants]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/009-governed-knowledge-publication-review-authority.md#L23-L32
[adr9-gates]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/009-governed-knowledge-publication-review-authority.md#L34-L35
[adr5-policy]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/005-knowledge-publication-approval.md#L7-L54
[adr5-index]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/005-knowledge-publication-approval.md#L56-L63
[adr4-inheritance]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/adr/004-knowledge-permission-inheritance.md#L7-L96
[iam]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/specs/06-governance.md#L3-L9
[connector-policy]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/specs/12-connector-access-modes.md#L35-L43
[knowledge-retrieval]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/specs/05-knowledge-workspace.md#L12-L41
[m6-roadmap]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/specs/14-implementation-package-roadmap.md#L79-L103
[m7-roadmap]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/specs/14-implementation-package-roadmap.md#L129-L146
[r01-freshness]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/milestone-6/m6.10e-authorized-confluence-reads.md#L117-L127
[r01-migrations]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/milestone-6/m6.10e-authorized-confluence-reads.md#L129-L133
[r01-fixture]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/apps/credential-worker/test/atlassian-onboarding.integration.ts#L3040-L3110
[publication-approval]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/application/src/publication.ts#L67-L154
[publication-index]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/application/src/publication.ts#L155-L188
[publication-transport]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/transport/src/operations/publication.ts#L8-L63
[mongo-review]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/adapters-mongodb/src/knowledge-publication.ts#L39-L74
[knowledge-fence]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/adapters-mongodb/src/knowledge-state.ts#L97-L158
[source-seal]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/adapters-mongodb/src/confluence-source-seal.ts#L97-L115
[confluence-authority]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/apps/api/src/durable-knowledge.ts#L68-L117
[index-distribution]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/packages/adapters-mongodb/src/production-retrieval.ts#L221-L253
[paired-suite]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/package.json#L20
[mongo-fixture]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/apps/credential-worker/test/run-mongo-provider.mjs#L8-L18
[eng001]: https://github.com/thepembeweb/agentcontext/blob/fe771b3c9fa54fa932938919e2b5fb4b15e799fa/docs/engineering/eng-001-ci-performance-optimization.md#L163-L188
