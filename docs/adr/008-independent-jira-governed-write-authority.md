# ADR 008 — Narrow Independent Jira governed-write authority

- Status: Accepted (owner architecture decision, 2026-12-09).
- Scope: M6.10d.2 authority foundation; M6.10d.3 protected Task creation.
- Related: [ADR 006](006-organisation-connector-restriction.md), [ADR 007](007-atlassian-cloud-authentication.md), [M6-SEQ-002](../../specs/14-implementation-package-roadmap.md#owner-approved-package-decomposition-m6-seq-002), [M6.10d.1 PR #81](https://github.com/thepembeweb/agentcontext/pull/81).

## Context

The existing general connector mutation rule requires Managed bindings. The protected Atlassian OAuth workload admits Independent enrollment with read-only Jira scopes. The existing synthetic Managed Jira Task creation and approval flow must remain intact. M6.10d.1 delivers protected deterministic reads, not protected writes.

## Decision

Retain the general Managed-only write rule and default-deny Independent mutations. Introduce a narrow explicit exception for the existing Jira Task creation use case only. An organisation must opt in to that specific capability through its canonical authorized, audited policy lifecycle. An eligible workspace owner must explicitly request and consent to a versioned write-capable OAuth profile. Preserve read-only enrollment and never silently promote its scope. Verify exact required scopes against official provider documentation at implementation; the proposed classic profile adds write:jira-work to the existing read:jira-user, read:jira-work and offline_access scopes. Consent, grant replacement, exclusive app/account coordination, refresh and retirement reuse the existing protected lifecycle; no parallel refresh ownership or credential store.

Every eligible mutation requires the intersection of current organisation opt-in, workspace and connector ownership authority, exact eligible OAuth enrollment, current provider-bound credential and grant generation, exact Jira cloud/site/project, approved tool and current policy, mandatory human approval bound to exact invocation and normalized arguments, current foreground execution lease and attempt, operation-specific upstream authorization, and protected workload admission. Explicit deny takes precedence. Caller-supplied pins do not grant authority. OAuth consent cannot substitute for application permission or approval; approval cannot substitute for current authority. Preserve transaction-aware fencing and documented external HTTP consistency limits.

## Scope and consequences

M6.10d.2 establishes the authority model, deny-by-default policy, scope-profile contracts, deterministic consent/verification, eligibility and exact approval binding tests. It must not expose a functioning Jira mutation sender (including deterministic mutation dispatch). M6.10d.3 separately delivers protected Task creation, durable invocation settlement and conservative unknown-outcome recovery, using the accepted approval and ledger infrastructure. No blind replay of ambiguous writes.

Keep other providers and operations under the original Managed-only rule. No cross-workspace delegation, background writes, bulk operations, issue deletion, update, comment or transition mutations are authorized by this ADR. Preserve all eight protected Jira reads and existing synthetic Managed Task creation semantics.

## Alternatives

- Global Independent write permission: rejected as unnecessarily broad.
- Automatic OAuth scope promotion: rejected; explicit upstream consent is required.
- Waiving human approval: rejected.
- Managed Atlassian authentication first: deferred, not required for this narrow design.

## Prerequisites and acceptance boundaries

Architecture approval does not authorize implementation before predecessor acceptance. M6.10d.2 requires merged M6-SEQ-002, independently accepted M6.10c including R01, and accepted M6.10d.1; M6.10d.3 requires accepted d.2. M6-SEQ-001 applies to the read slice only. M6.10c-001 and M6.10c-002 were unresolved at decision time. Subsequent [PR #83](https://github.com/thepembeweb/agentcontext/pull/83) and its [independent source acceptance record](../milestone-6/m6.10c-r01-refresh-retirement-recovery.md#independent-source-acceptance--2026-12-09) close both findings within deterministic source scope. Verify required current-main validation before commencement. M6.9e-P02-001 through -003 remain open. Applicable actual Atlassian and selected-secret-provider compatibility, effective protected deployment isolation and authority-record integrity, explicit controlled live approval, M6.12 and M7 gates remain unchanged. No actual OAuth consent, provider mutation, live dispatch or production deployment is authorized by this ADR.
