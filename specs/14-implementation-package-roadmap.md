# Focused implementation package roadmap (M3–M8)

Approved delivery decomposition; architecture specs remain authoritative. M2 unchanged. Package count evolves through explicit approved splits and amendments. IDs are stable; packages are assignments, not necessarily services or PRs. Start only after predecessor acceptance and reconcile current branch/ADRs. Implementation status and acceptance evidence are maintained in package documentation and PRs.

## M3 — Agent Framework

| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| M3.1 Agent composition contracts | M2 acceptance | Versioned profiles, archetypes, skills, tools and knowledge scopes | Pinned versions and invalid references tested |
| M3.2 Model Gateway | M3.1 | Structured model calls, scripted adapter, usage, budgets, retry/cancellation | Deterministic tool calls and bounded failures |
| M3.3 Execution lifecycle | M3.1,M3.2 | Execution repository, queue, worker and legal transitions | Duplicate delivery and cancellation tested |
| M3.4 Checkpoints and leases | M3.3 | LangGraph-compatible checkpoint port, leases and fencing | Worker replacement resumes; stale commits rejected |
| M3.5 Tool invocation ledger | M3.4 | Stable invocation IDs, argument hashes, intent/outcome and replay | Completed results reused; unknown outcomes classified |
| M3.6 LangGraph runtime | M3.2–M3.5 | Actual graph, routing, context and bounded loops; gateway port | Real graph recovery and scripted tool calls |
| M3.7 Tool Gateway | M3.1,M3.5 | Registry, schema validation, permission and connector resolver, redaction | Denied calls never reach adapter; writes disabled until M4 |
| M3.8 Simulated AWS connector | M3.7 | Managed onboarding, Independent configuration, shares and capability probes | Wrong scope and revoked shares denied; no credentials |
| M3.9 Lambda tool library | M3.8 | Synthetic inventory, configuration, metrics and logs | Deterministic scoped tool results |
| M3.10 Lambda Insights Agent | M3.6,M3.9 | Investigation, authorised knowledge, evidence and chart output | Actual graph returns cited findings |
| M3.11 Knowledge Assistant | M3.6,M3.7 | Authorised retrieval, clarification, abstention and citations | Restricted evidence excluded |
| M3.12 Agent Workspace management | M3.1,M3.7,M3.8 | Catalog, profiles, skills, tools, bindings and configuration UI | Role-scoped management journeys |
| M3.13 Agent execution experience | M3.6,M3.10,M3.11 | Chat, ordered streaming/replay, history, cancellation and basic traces | Reconnect and revocation tests; mock labelled replay if needed |
| M3.14 Integration and acceptance | M3.1–M3.13 | Recovery, permissions, parity and agent journeys | M3 gate green; no external credentials |

M3.3 uses the accepted M3.1 composition and M3.2 internal Model Gateway contracts for usage evidence. The lifecycle remains provider-independent. See [M3.3 execution lifecycle](../docs/milestone-3/m3.03-execution-lifecycle.md) for scope, accounting guarantees, test evidence and limitations.

## M4 — Governance

| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| M4.1 Tool permission policies | M3 acceptance | Per-user/tool allow, deny, approval-required | Deny precedence and resource scope tested |
| M4.2 Human approval domain | M4.1 | Approver eligibility, expiry, argument hash, invocation binding and audit | Single-use approval and changed arguments tested |
| M4.3 Approval interruption and resumption | M4.2 | LangGraph interrupt, checkpoint resume, denial/expiry | Resume reauthorises; denial has no effect |
| M4.4 Safe write execution | M4.3 | Simulated Jira writes, idempotency and reconciliation | Crash windows and unknown outcome handling tested |
| M4.5 Guardrails and execution limits | M4.1 | Input limits, output redaction, injection resistance and budgets | Adversarial inputs and budget exhaustion tested |
| M4.6 Connector governance | M4.1 | Delegation, provider restrictions, scheduled consent and revocation | Creator-only default; expired/revoked grants denied |
| M4.7 Tracing and audit | M4.3,M4.4 | Correlated model/tool/approval/checkpoint events | Redacted trace and audit with scoped access |
| M4.8 Agent evaluation engine | M4.7 | Versioned datasets, trajectory/policy/task assertions, judge port | Regression detected; scripted scores labelled; metric access scoped |
| M4.9 Governance and evaluation UI | M4.1–M4.8 | Policy editor, approval inbox, trace explorer and evaluation comparisons | Authorised end-to-end journeys |
| M4.10 Security and acceptance | M4.1–M4.9 | Replay, bypass, evaluation isolation and parity | Approval graph resumes safely; denial no side effect |

## M5 — Integrated Product

| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| M5.1 Trigger framework | M4 acceptance | Scheduled, one-time, webhook, identities and deduplication | Virtual clock, authenticated webhook simulation and reauthorisation |
| M5.2 Scout archetype | M5.1 | Monitoring windows, anomaly state and deduplication | Repeated anomaly does not duplicate notification |
| M5.3 Lambda Scout | M5.2 | Anomalies, daily/weekly reports and Insights handoff | Virtual clock triggers scoped investigation |
| M5.4 Artifact framework | M4 acceptance | Immutable versions, provenance, ACL and storage port | Restricted artifact access denied |
| M5.5 Reports and charts | M5.4 | Structured reports, charts, history and export | Safe rendering and versioned exports |
| [M5.6 Agent template library](../docs/milestone-5/m5.06-agent-template-library.md) | M4 acceptance | Versioned templates, inputs and predefined tools | Invalid configuration rejected |
| [M5.7 No-code Agent Builder](../docs/milestone-5/m5.07-no-code-agent-builder.md) | M5.6 | Guided template configuration and test execution | Nontechnical user creates valid scoped agent |
| [M5.8 AI-assisted skill authoring](../docs/milestone-5/m5.08-ai-assisted-skill-authoring.md) | M5.6 | Guided questions, reviewable drafts, user-specific versions | No privilege expansion; version pinning |
| M5.9 Connector management extensions | M4 acceptance and M5.8 | Workspace Resource Groups, exact destination mappings, transactional activation and attributable recovery | [M5.9 acceptance evidence](../docs/milestone-5/m5.09-connector-management-extensions.md) covers filtered scope, rollback, fresh consent and explicit resumption |
| M5.10 Scenario Lab | M5.1,M5.2 | Virtual clock, fault injection, scenario/reset controls | Reset fences jobs; demo controls excluded from live |
| [M5.11 Integrated showcase](../docs/milestone-5/m5.11-integrated-showcase.md) | M5.1–M5.10 | Flagship journey, accessibility and UX polish | All three pillars offline; restricted-user variant |

## M6 — Live Infrastructure

| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| M6.1 MongoDB repository foundation | M5 acceptance | [Schemas, indexes, transactions, migrations and conformance](../docs/milestone-6/m6.01-mongodb-repository-foundation.md) | Memory/Mongo contract parity, pending independent review |
| [M6.2 Durable IAM](../docs/milestone-6/m6.02-durable-iam.md) | M6.1 | Accounts, credentials, sessions, memberships, policies and bootstrap migration | Owner safeguards and restart durability, independent review pending |
| [M6.3 Durable Knowledge Workspace](../docs/milestone-6/m6.03-durable-knowledge-workspace.md) | M6.1,M6.2 | Revisions, snapshots, provenance, publications and evaluations | Immutable history and permission continuity |
| [M6.4 Durable execution state](../docs/milestone-6/m6.04-durable-execution-state.md) | M6.1,M6.2 | Checkpoints, ledger, leases, approvals and recovery | Restart and stale-worker tests |
| [M6.5 SQS and execution workers](../docs/milestone-6/m6.05-sqs-execution-workers.md) | M6.4 | Outbox, queue delivery, retry, DLQ and fencing | Independent acceptance completed and migration 005 published. [PR #54](https://github.com/thepembeweb/agentcontext/pull/54) |
| [M6.6 OpenAI Model Gateway adapter](../docs/milestone-6/m6.06-openai-model-gateway-adapter.md) | M5 acceptance | Structured outputs, tools, usage, limits and cost | Controlled live conformance; no mock fallback |
| M6.7 Production retrieval | M6.3 | Migration 006, versioned embeddings, Atlas Search/Vector Search, RRF, Voyage and atomic corpus activation | Accepted in PR #55 with published migration 006. [Implementation and verification](../docs/milestone-6/m6.07-production-retrieval.md) |
| M6.8 Live AWS connector | M6.2, accepted M6.11A.1 | CloudFormation, STS, verification and SDK tools | Controlled account probes, scoped temporary credentials |
| M6.8a AWS connector setup | M6.8 baseline dependencies, M3.8, M3.9 | Managed pending setup, versioned template, protected External ID and recovery | [Offline policy, persistence and provider gates](../docs/milestone-6/m6.08a-aws-connector-setup.md) |
| M6.8b AWS verification | Accepted M6.8a | Exact installation, trust and regional probes, verified inventory and activation | [Scoped verification and activation eligibility](../docs/milestone-6/m6.08b-aws-onboarding-verification.md), independent review and deployed acceptance pending |
| [M6.8c STS credential management](../docs/milestone-6/m6.08c-aws-sts-credential-management.md) | Accepted M6.8b | Bounded sessions, cache and revocation fencing | Exclusive expiry and current credential, policy and share |
| [M6.8d Live AWS SDK tools](../docs/milestone-6/m6.08d-live-aws-sdk-tools.md) | Accepted M6.8c | Governed Lambda and CloudWatch reads | Exact verified resource scope and approved output projections |
| [M6.8e Revocation and integrated acceptance](../docs/milestone-6/m6.08e-live-aws-acceptance.md) | Accepted M6.8d | Controlled protected workload, upstream observations and interactive Lambda Insights | Independently review implementation, then obtain selected-provider, deployed isolation and separately approved live AWS evidence |
| [M6.9a GitHub provider verification](../docs/milestone-6/m6.09-live-github-connector.md) | M6.2, accepted M6.11A.1 | GitHub App and fine-grained PAT identity, discovery, selected repository and owner evidence, bounded worker transport | Deterministic provider conformance and independent acceptance of PR #59 |
| M6.9b Pending onboarding and governed repository selection | Independently accepted M6.9a | Protected credential admission, trusted App/account binding, installation verification, selection and scope updates | Current authority, callback replay protection, interrupted onboarding recovery and abandonment. Candidate reuses M6.8a receipts and exact-version recovery. Verified selection remains inactive pending a real workspace projection and applicable share. [Implementation and recovery guide](../docs/milestone-6/m6.09-live-github-connector.md#m69b-design-decision) |
| M6.9c Credential action workload | Independently accepted M6.9b and M6.8c | Canonical workspace enrollment, explicit Managed shares, exact-version activation, protected repository identity check and scoped installation token cache | Both configured secret adapters, dispatch and disclosure custody, durable configuration withdrawal, detached acquisition capacity, governed replacement and local isolation. Live dispatch requires deployment acceptance. [Architecture and runbook](../docs/milestone-6/m6.09-live-github-connector.md#m69c-credential-action-workload) |
| [M6.9d Authorized GitHub reads](../docs/milestone-6/m6.09d-authorized-github-reads.md) | Independently accepted M6.9c | Tool Gateway and foreground repository knowledge source, metadata, branches, immutable refs, directory and file reads | Exact repository authority, execution and publication fences, bounded results and both secret providers. |
| [M6.9e Management UI and integrated acceptance](../docs/milestone-6/m6.09e-github-management-live-acceptance.md) | Independently accepted M6.9d | Connector creation, status, selection, verify/reconnect, scope change, replacement and revocation, API and OpenAPI | Mock/simulated parity, controlled live GitHub acceptance and applicable provider/deployment isolation evidence |
| M6.10 Live Atlassian connectors | M6.2, accepted M6.11A.1 | Feasibility gate, supported auth, Jira/Confluence scoped access | Provider terms and background token lifecycle verified |
| M6.11A Secret Management Foundation | M6.1, M6.2, connector governance, M6.4 authority and fencing | Secret storage, credential metadata, ownership, versioning, rotation and revocation | Migration 007; shared implementation accepted; AWS-specific live acceptance deferred, not passed. |
| M6.11A.1 MongoDB Secret Provider | Accepted M6.11A | Encrypted MongoDB vault default; configurable AWS alternative; provider-bound references | [Migration 008, operator procedures and evidence](../docs/milestone-6/m6.11a.1-mongodb-secret-provider.md). Independent acceptance and deployed isolation required |
| [M6.11B.1 Durable Persistence and Provider Foundation](../docs/milestone-6/m6.11b-triggers-durable-tasks-artifacts.md) | M6.11A, M6.2, M6.4, M6.5 | Durable triggers, task versions, occurrences, runs, condition state, notification outbox, EventBridge reconciliation, S3 artifact versions and cleanup foundations | Canonical migration 010 over 009, repository conformance, terminal schedule repair, bounded S3 reads and independent review |
| M6.11B.2 Background Execution Authority and Integrated Delivery | Independently accepted and merged M6.11B.1 | Task-bound consent and credential delegation, scheduled principal, transactional execution dispatch, webhook ingress, revocation, integrated monitoring, delivery, retention and existing UI | End-to-end authorization, recovery, security, operator evidence and independent review |
| M6.12 Live integration acceptance | M6.1 through M6.10, M6.11A, M6.11A.1, M6.11B.1 and M6.11B.2 | Conformance, restart recovery, live retrieval/model quality | No silent mock fallback; required adapters verified |

[ENG-002](../docs/engineering/eng-002-temporary-accelerated-pilot-delivery.md) permits temporary validation deferral on eligible packages after explicit activation and accepted predecessors. Standard ENG-001 validation must be restored at the start of M7.8, and exact integrated evidence and register closure are required for M7.8 acceptance. Existing security and live gates apply throughout.

### M6.10 Live Atlassian implementation packages

| Package | Responsibility | Dependency |
| --- | --- | --- |
| [M6.10a](../docs/milestone-6/m6.10-live-atlassian-connectors.md) | Authentication feasibility and provider verification | M6.2 and accepted M6.11A.1 |
| M6.10b | Pending onboarding, credential admission and resource selection | Accepted M6.10a |
| M6.10c | Protected credential action workload | Accepted M6.10b |
| M6.10d | Authorized Jira reads and governed writes (parent package) | Acceptance of M6.10d.1–3; see [M6-SEQ-002](#owner-approved-package-decomposition-m6-seq-002) |
| M6.10d.1 | Authorized Jira reads | Accepted M6.10c, with the isolated commencement exception in [M6-SEQ-001](#owner-approved-sequencing-amendment-m6-seq-001); accepted and merged via [PR #81](https://github.com/thepembeweb/agentcontext/pull/81) |
| M6.10d.2 | Independent governed-write authority and explicit write-capable OAuth consent | Independently accepted M6.10c (including R01), accepted M6.10d.1, and owner-approved write-authority architecture decision |
| M6.10d.3 | Protected Jira Task creation, approval, invocation settlement and unknown-outcome recovery | Independently accepted M6.10d.2 |
| M6.10e | Authorized Confluence reads and knowledge acquisition | Accepted M6.10c |
| M6.10e-R02 | Governed Knowledge Publication Review Authority ([issue #90](https://github.com/thepembeweb/agentcontext/issues/90)) | Restricted-scope M6.10e-R01 integration and [ADR 009 accepted with mandatory implementation conditions](../docs/adr/009-governed-knowledge-publication-review-authority.md#status) |
| M6.10f | Management UI, protected deployment and integrated acceptance | Accepted M6.10d and M6.10e |

PR #92 integrated the documentation-only ADR 009 acceptance amendment and cleared R02 commencement. PR #93 delivered the required independent positive and negative deterministic runtime evidence on both configured secret providers. M6.10e-002 is resolved within deterministic implementation scope. [R02 acceptance and integration](../docs/milestone-6/m6.10e-r02-publication-review-authority.md#independent-deterministic-close-out)

M6.10d and M6.10e may progress independently once their shared protected contracts are stable. M6.10 completes after independent acceptance of all applicable implementation and live gates. The existing M6.12 prerequisites apply.

### Owner-approved sequencing amendment M6-SEQ-001

On 2026-12-08 the owner authorized M6.10d to start isolated deterministic implementation, integration testing, engineering documentation and independent source review before M6.10c independent acceptance. The decision applies to baseline `b3e2d7a520cfa8fb6222396ee626ebca30e91488`. The [PR #80 integration exception](https://github.com/thepembeweb/agentcontext/pull/80#issuecomment-7526348879) allows the M6.10c merge. At the time of this decision M6.10c-001 and M6.10c-002 were open and M6.10c-R01 remained a separate obligation. See the subsequent acceptance update below. M6.10d must fail closed wherever those predecessor recovery or authority conditions prevent safe operation. [M6.10d owner decision and implementation record](../docs/milestone-6/m6.10d-authorized-jira-tools.md#owner-decision-m6-seq-001)

This decision is limited to M6.10d commencement. Independent M6.10d source review and deterministic acceptance remain mandatory. Integration into main requires separate owner authorization after review. M6.10e and M6.10f retain their predecessor gates. Deterministic Jira reads were delivered subject to independent acceptance and subsequently accepted and merged in PR #81. The Managed and Independent authority boundary blocks protected governed writes, and write-capable OAuth consent requires separate implementation and acceptance. The subsequent package decomposition is recorded in M6-SEQ-002 below; the early commencement exception applies to the read slice only.

Actual Jira operations, external OAuth consent and registration, live dispatch, production writes and background credential authority remain outside this approval. Applicable security findings, actual provider and selected-secret-provider compatibility, protected deployment isolation, explicit live approval and existing M6.12 and M7 prerequisites still gate live acceptance.

### Owner-approved package decomposition M6-SEQ-002

On 2026-12-09 the owner approved splitting M6.10d into the three independently reviewable packages above and integrating PR #81 as M6.10d.1. The exact accepted read candidate is `f06a3613346a08832061c2de34f36336e2a7e645`, merged as `de450f20ee2f18a902f423f0feaaaa948470a0f3`. All three M6.10d-R01 findings are resolved within the deterministic read scope. [Durable owner decision](https://github.com/thepembeweb/agentcontext/pull/81#issuecomment-7542346814).

M6.10d.2 requires the owner-approved [ADR 008 — Narrow Independent Jira governed-write authority](../docs/adr/008-independent-jira-governed-write-authority.md) and accepted predecessor prerequisites before implementation. Preserve the general Managed-only write rule unless that decision explicitly authorizes a narrow Independent Jira Task creation exception. Any write-capable OAuth profile requires explicit consent and verification; existing read-only grants remain read-only. M6.10d.3 retains the existing create-only Task mutation scope and must use exact approvals, durable invocation and conservative unknown-outcome recovery. Update, comment and transition mutations remain deferred. The parent M6.10d remains incomplete until all three slices receive applicable acceptance.

M6-SEQ-001 applies to M6.10d.1 only. This decomposition authorizes no further early implementation, live operations, background credential authority or production deployment. M6.9e-P02-001–003 remain unresolved. M6.10e and M6.10f retain their predecessor gates, and M6.12 and M7 requirements are unchanged.

On 2026-12-09, [PR #83](https://github.com/thepembeweb/agentcontext/pull/83) resolved M6.10c-001 and M6.10c-002 within the deterministic source scope. The [independent source acceptance record](../docs/milestone-6/m6.10c-r01-refresh-retirement-recovery.md#independent-source-acceptance--2026-12-09) records the reviewed candidate and merge `350069eae8a28b2feb07fce65489914cfc757bce`. This satisfies the deferred M6.10c source prerequisite; required current-main validation and all applicable provider, security, live and deployment gates remain separate.

### Deterministic predecessor close-out

M6.10-AC records deterministic parent acceptance of M6.10d and M6.10e at main `7416f6b43ed727226967ee89edfab7078baa39b7`. The Jira close-out completes the independent M6.10d.3 review left outstanding by the PR #86 integration exception. The Confluence close-out applies the already accepted and integrated R02-R01 evidence. [Jira parent acceptance](../docs/milestone-6/m6.10d-authorized-jira-tools.md#deterministic-parent-acceptance) · [Confluence parent acceptance](../docs/milestone-6/m6.10e-authorized-confluence-reads.md#deterministic-parent-acceptance)

The predecessor evidence supports commencement of deterministic M6.10f management UI and integration preparation under the existing dependency row. Protected deployment and actual Atlassian operations require separate authorization and evidence. M6.10e-003 upstream permission freshness, M6.9e-P02-001–003, actual Atlassian and selected-secret-provider compatibility, physical isolation and applicable M6.11B.2, M6.12 and M7 gates remain open. The existing [M7 pilot sequencing exception](#owner-approved-sequencing-amendment-2026-12-09) governs separately authorized isolation work before full M6 acceptance. [Integrated close-out](../docs/milestone-6/m6.10-live-atlassian-connectors.md#deterministic-predecessor-close-out)

### M6.10f management implementation

The candidate records the workspace overview, protected deterministic onboarding, exact resource selection, lifecycle controls and handoffs to existing Knowledge and governance surfaces. Integrated browser acceptance and a dedicated protected Independent Jira Task browser workflow remain open. [M6.10f architecture and acceptance](../docs/milestone-6/m6.10f-atlassian-management-ui-and-integrated-acceptance.md)

### Durable connector mode migration conformance

M6.1 must condition the workspace mode update on the reviewed source mode and exact dependency revisions. Commit connector and share activation, binding and group replacements, mode, audit and terminal receipt atomically. Persist attempt attribution to the initiating organisation, workspace, principal and authenticated session. After an ambiguous acknowledgement or restart, recovering the same attempt must return its durable outcome idempotently. Failure must roll back safely or enter an explicit paused recovery state that prevents mixed-mode operational access.

M6.12 must exercise those guarantees across process crashes, concurrent confirmation and stale distributed workers. Fence workers against the committed configuration generation and invalidate old credential caches before admitting destination work. Verify that executions, approvals, profile and skill versions, knowledge provenance and artifact bytes and digests retain their immutable historical evidence. [M5.9 offline fixtures and limits](../docs/milestone-5/m5.09-connector-management-extensions.md#independent-review-m59-002)

## M7 — Controlled Pilot Deployment and Core Functionality Acceptance

### Owner-approved sequencing amendment (2026-12-09)

The owner prioritizes earlier core-functionality testing and a cost-conscious, controlled internal pilot. M7 is narrowed to pilot deployment and acceptance; comprehensive production hardening moves to M8. Historical package IDs remain stable: M7.3–M7.7 are deferred in full scope and mapped to M8.1–M8.5, not reused. M7.8 is narrowed to pilot acceptance; full production acceptance moves to M8.7. M7.1 and M7.2 retain their IDs and mandatory security requirements. This amendment supersedes earlier M7 operational sequencing statements, not their security or live-acceptance requirements.

| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| M7.1 Minimal pilot CDK infrastructure | M6 acceptance; isolated preparation exception below | Cost-conscious single pilot environment, required API/workers, networking, queues, storage, database and selected secret provider | Reviewed synth, controlled deployment and bounded costs |
| M7.2 Essential physical execution isolation and security | M7.1 pilot infrastructure | Separate workload identities, protected credential/key custody, least privilege, authenticated workload communication, restricted egress, applicable threat review and mandatory remediation | Actual deployment isolation evidence; ordinary orchestration cannot obtain connector secrets or decryption keys |
| [M7.P1-A Offline pilot operational readiness preparation](../docs/milestone-7/m7.p1a-pilot-operational-readiness.md) | M7.1 and M7.2 source integration; owner-approved exception below | Readiness manifest, offline tooling, deterministic fixtures, runbooks and deployment acceptance procedures | Independent source review and applicable standard ENG-001 validation; actual gates remain open until actual evidence is independently accepted |
| [M7.P1-B Pilot deployment authorization and operational preflight preparation](../docs/milestone-7/m7.p1b-pilot-authorization-and-preflight.md) | Accepted M7.P1-A integration at `c612d9e6240011aebaaffc58aa9702f778ea260f` and the owner-approved sequencing exception below | Offline owner decision register, configuration worksheet, release and operational evidence requirements, and an unsigned proposal for a bounded, non-dispatching pilot using the existing M7.1, M7.2 and M7.P1-A tooling | Independent preparation-only source review and applicable exact-candidate ENG-001 validation. All 17 actual readiness gates remain open pending independent acceptance of actual evidence. |
| M7.P1 Pilot deployment and configuration | M7.1, M7.2 | Repeatable operator-controlled deployment, configuration, migration gates, basic rollback, essential logging/health/alerts, bounded capacity, budget limits and essential backup/recovery | Smoke checks, rollback and minimum recovery exercised; named operator and incident/stop procedure |
| M7.8 Controlled pilot and core functionality acceptance | M6 acceptance, M7.1, M7.2, M7.P1; per-capability gates below | Representative internal users, controlled accounts and data, core Agent and Knowledge Workspace journeys, approved integrations, approvals, artifacts and applicable durable tasks | Explicit pilot-only approval; documented enabled capability matrix, limitations, feedback and exit/stop conditions |

**Continuous core functionality testing:** use QA-001 now for local mock/simulated journeys, synthetic data, personas, Scenario Lab and recorded feedback. Controlled actual adapter tests remain subject to their M6 gates. No need to wait for M8 for approved pilot testing. After M6, prioritize defects and essential pilot usability fixes; advanced Phase 2 features remain deferred.

**Sequencing and live safety:** M6 acceptance remains required for M7 pilot acceptance. To avoid circular dependencies where M6.12 or connector acceptance requires actual physical isolation evidence, isolated M7.1 infrastructure preparation and M7.2 deployment/isolation verification may proceed before full M6 acceptance only as necessary to establish those prerequisites, under explicit owner approval of the deployment scope. This does not authorize external connector actions. Local/synthetic testing remains available. No actual connector or model operation is authorized by this roadmap alone. Before enabling any actual capability, require its applicable selected-provider compatibility, upstream permission, protected deployment isolation, current authorization, security finding disposition and separately approved controlled live operation. M6.9e-P02-001–003 and all other applicable unresolved mandatory findings remain open until independently resolved; disable affected capabilities until their gates pass. Background execution requires accepted M6.11B.2. No production/customer access is authorized by pilot acceptance.

**M7.P1-A sequencing exception (owner approved 2026-12-11):** M7.P1-A may start after M7.1 and M7.2 source integration at the accepted M7.2 baseline `295cb9bce3714c12955a792373195f5dee90bc87`. The exception covers offline preparation only. Synthetic receipts do not satisfy actual gates. M7.P1 retains its M7.1 and M7.2 acceptance dependencies. Any earlier deployment to establish M7.2 isolation evidence uses the existing M7.2 sequencing exception and separate owner authorization through M7.1's signed proposal and locked template. ADR 010 remains proposed, protected external dispatch remains disabled, and M7.8 retains its entry gates.

**M7.P1-B sequencing exception (owner approved 2026-12-11):** M7.P1-B may begin after accepted M7.P1-A integration, before actual M7.2 isolation acceptance, solely to prepare and independently review the offline package above. Executable verification uses deterministic checks and disposable fixtures. The readiness manifest continues to report `deploymentReady: false` and `protectedExternalDispatch: "disabled"`. ADR 010 remains proposed. Any live environment observation, AWS deployment, real secret access, production database operation, connector or model operation, or ADR 010 implementation requires separate authorization under the applicable gates. Any earlier deployment to establish M7.2 isolation evidence remains governed by the existing M7.2 sequencing exception and requires separate owner authorization through the M7.1 signed proposal and locked template. M7.P1 deployment and recovery acceptance, M7.8 entry gates, and applicable M6 prerequisites remain in force.

**Pilot minimums are not deferred:** TLS, authentication/authorization, secret protection, minimum privilege and egress isolation, applicable security remediation, safe migration and rollback, essential health/logging and alerts for failed/stuck or unknown outcomes, fixed bounded capacity and cost controls, essential backups and tested recovery, retention and incident response. Use non-sensitive or explicitly approved test data and restricted users; avoid production credentials/data unless specifically authorized through applicable gates. Existing ENG-001 and independent review rules remain unchanged. Record disabled capabilities and residual risks; no public release or production certification.

## M8 — Production Hardening and Operational Maturity

Full production readiness remains mandatory before broader customer access or production release. Pilot feedback may inform sizing and prioritization; it does not waive acceptance.

| Package | Historical mapping | Dependencies | Scope and acceptance |
|---|---|---|---|
| M8.1 Full CI/CD and environments | M7.3 | M7 pilot acceptance | Staging/production gates, automated releases, migration safety and rehearsed rollback |
| M8.2 Advanced observability | M7.4 | M7 pilot acceptance | OpenTelemetry, CloudWatch, correlation, dashboards, SLOs and actionable alerts; operational failure modes observable |
| M8.3 Independent workload scaling | M7.5 | M8.2 | Queue scaling, backpressure, quotas, provider limits and load tests demonstrating bounded resource pressure |
| M8.4 Comprehensive backup and disaster recovery | M7.6 | M7 pilot acceptance | Full backup/restore, artifact recovery, agreed RTO/RPO and rehearsed recovery |
| M8.5 Advanced security hardening | M7.7 | M7.2, M8.1 | Comprehensive threat model, scanning, TLS, secrets, retention, incident response and independent remediation; mandatory pilot controls already enforced |
| M8.6 Cost optimization and capacity planning | New | M8.2, M8.3 | Pilot-informed usage, cost budgets, capacity and resilience tradeoffs; measured cost and capacity evidence |
| M8.7 Full production acceptance and release | Remaining M7.8 scope | M7 acceptance, M8.1–M8.6 | Load/failure injection, security and recovery evidence, operational runbooks and explicit release decision |

M7.3–M7.7 are historical IDs, deferred to their M8 mappings; do not commence them as separate M7 packages. Existing references to production release or full M7 readiness refer to M8.7 under this amendment. Phase 2 remains separate.

## Sequencing and subassignments
M3.6 uses the ToolGateway port; integrate actual gateway in M3.7 before agents. M3.10 chart output is structured data; full artifact lifecycle M5. Accepted M6.11A.1 precedes M6.8–10; trigger/artifact work follows its own dependencies. M6.8a template/pending setup, b onboarding/verification, c STS/cache, d SDK tools, e revocation/integration. M6.9 completes after independent acceptance of M6.9a through M6.9e. M6.12 requires that full acceptance. M6.9a adds no migration. Published migrations 001–010 and their checksums are immutable. Accepted M6.8a (PR #58) published `009-aws-connector-setup`. M6.11B.1 (PR #60) published 010 for durable tasks and artifacts. M6.9b allocates 011 for GitHub setups and immutable coverage. Split other large packages similarly with explicit review gates. Validate MongoDB checkpoint compatibility, Atlas index consistency, AWS IAM constraints and Atlassian authentication before live implementation. Physical credential isolation is required before live external action use, not postponed until public release.

## Package assignment protocol
Each assignment identifies baseline SHA, target branch, predecessor acceptance, relevant specs/ADRs, exact scope and exclusions, contracts, implementation, security invariants, focused tests, acceptance criteria and completion evidence. Read persistent engineering instructions. No speculative scaffolding. Keep contracts canonical; shared application rules, browser-safe mock, actual simulated graph, no live credentials before M6. Run affected tests and full milestone gates; document exact commands/results and limitations. Independent review of pinned commit before integration. Stop at package boundary. Use milestone integration branch and short-lived package branches or reviewed sequential commits; parallelise only stable non-conflicting contracts. Do not merge without approval.

## Allocation
Copilot default for routine contracts, services, UI, adapters and tests; Codex preferentially for checkpoints, leases, ledger, graph, tool gateway, approvals, reconciliation and database concurrency. Allocation flexible; handoff includes commit, tests, remaining findings. Independent reviewer must not approve its own implementation. No guarantee of reduced usage.

## Scope and gates
M3–M5 infrastructure-free. M6 real adapters and controlled integration; M7 controlled pilot and core functionality acceptance; M8 full production hardening and release. Preserve existing backlog: additional agents/Scouts, FinOps, Pinger, Security, full GraphRAG, programmatic sandbox, advanced artifact sharing/slides, self-hosted inference and behavior library. M5 Resource Groups optional, never access grants. Follow specs 01–09, 11–13 and accepted ADRs; no new functional scope implied by decomposition. Detailed individual prompts generated just in time against accepted baseline, not pre-generated here.

## M5 extension — Agent Tasks and Notifications
| Package | Dependencies | Scope | Acceptance |
|---|---|---|---|
| [M5.12 Agent Tasks lifecycle](../docs/milestone-5/m5.12-agent-tasks-lifecycle.md) | M5.1,M4.6,M3.3 | Versioned tasks, consent, dispatch, run history, fencing | Idempotent creation and lifecycle, revocation blocks dispatch |
| [M5.13 Conversational task creation](../docs/milestone-5/m5.13-conversational-task-creation.md) | M5.12,M3.13 | Proposal, confirmation, chat card and editor | Confirmed task created once; no fabricated success |
| [M5.14 Conditional monitoring and delivery](../docs/milestone-5/m5.14-conditional-monitoring-delivery.md) | M5.12,M5.2 | Verdicts, condition state, outbox, dedup, stop rule, in-app channels | Silent no-match; one notification per match; retry and revocation tests |
| M5.15 [Task management and notification centre](../docs/milestone-5/m5.15-task-management-notification-centre.md) | M5.13,M5.14 | Management UI, inbox, history and deep links | Permission-aware lifecycle and delivery journeys |

M5.11 depends additionally on M5.12–M5.15. M6.11B includes durable task/run/notification/outbox storage and EventBridge scheduling; M7 validates essential pilot recovery; M8 validates comprehensive production recovery. See [spec 15](15-agent-tasks-notifications.md). M3/M4 unchanged.

## M5.10 integration handoff

M5.11 can discover version 1 manifests through the organisation-owner demo API and link to existing product observations. Native Scout evidence requires the simulated Fastify composition. The release evidence and supported modes are documented in the [M5.10 handoff](../docs/milestone-5/m5.10-scenario-lab.md).

## Approved secret-provider strategy amendment (2026-12-04)

M6.11A shared implementation and migration 007 are accepted for integration on reviewed head `95c4f6e73787fe484de955ecc7d58d99b4dc8e47` (all three combined hosted jobs passed, run 47249650224). M6.11A-003 real AWS service/IAM and physical workload evidence is **deferred, not passed**. The AWS adapter, policies and acceptance runner remain intact. No live connector dispatch is enabled by this decision.

M6.11A.1 adds an encrypted MongoDB secret-material provider as the default for new deployments, with AWS Secrets Manager explicitly selectable. Reuse the shared lifecycle, governance and exact-version ports. MongoDB may persist authenticated ciphertext and wrapped data keys, never plaintext credential material or unwrapped master keys. Master keys are provisioned outside MongoDB and unavailable to orchestration. Existing AWS references remain AWS-bound. No silent fallback or instant provider migration. Configuration is deployment-level in V1; per-organisation overrides and automated provider migration are deferred. See [M6.11A.1 specification](16-mongodb-secret-provider.md) once published.

Acceptance is separated into shared implementation, selected-provider service compatibility, and actual deployment isolation. M6.8–M6.10 implementation starts after M6.11A.1 acceptance; live external actions require the selected provider's applicable live compatibility and actual physical isolation evidence, including inability of orchestration to obtain secrets or decryption keys. MongoDB clients need not test AWS Secrets Manager; AWS connector STS/customer IAM remains required when using AWS resources. M6.12 exercises the selected provider end to end; M7.2 validates actual pilot deployment isolation and mandatory security; M8.5 completes advanced production hardening. Dedicated distributed acceptance infrastructure is optional and justified by risk, not a prerequisite to merging the foundation. A trusted coordinator with bounded local journal may support service compatibility testing, but does not prove physical deployment isolation.

Engineering backlog: [ENG-001 CI performance and validation optimization](../docs/engineering/eng-001-ci-performance-optimization.md) stages measurement, shadow development checks and exact-candidate full acceptance before any required gate transition.

## QA-001 developer testing experience (2026-12-07)

[QA-001 specification](engineering/qa-001-developer-testing-experience.md) is an approved parallel engineering workstream for isolated manual QA. QA-001A creates root `qa-tests/` and `user-journeys/` documentation and actual capability coverage; B provides repeatable synthetic persona and feature seeds; C adds development-only DEVUI with real session switching; D integrates Scenario Lab; E adds interactive test tracking and export. A and B may overlap only after stable shared fixture identifiers are agreed; C depends on B. Start with A. No new production IAM roles, live dispatch, production impersonation or destructive reset of normal data. PR #71 was merged under an owner-authorized development-testing exception; P02-R01 findings and live acceptance gates remain open. This workstream does not change M6.12 or M7 prerequisites, CI policy or the existing implementation strategy.
