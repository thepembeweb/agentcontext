# Governance and IAM specification
## Protected publication decisions

A currently eligible issuer can assign or revoke a named independent reviewer for one immutable Confluence proposal. Current content entitlement, inherited policy and exact provenance apply at disclosure, decision and publication. Canonical approval invalidation preserves review history after authority withdrawal. [ADR 009](../docs/adr/009-governed-knowledge-publication-review-authority.md)

## Identity
Self-managed MongoDB schema in real mode; in-memory in simulated. Users, credentials, sessions, organisation, workspace memberships, resource grants, tool policies, approval requests and audit events. No public signup or hosted IdP. Bootstrap first owner through CLI with interactive password; demo seed credentials explicitly synthetic. Owner invites existing account or creates temporary password displayed once; force change, expiry, revoke sessions. Argon2id password hashing, opaque random session tokens stored hashed, secure HttpOnly SameSite cookies, CSRF protection for mutations, rate limiting and generic login errors. Local HTTP exception only for localhost development. Owner API for managing organisation owners later; prevent last-owner removal.
## Authorisation
Default deny; workspace owner/editor/viewer baseline, explicit resource grants and policy restrictions. Define permission matrix per operation before coding. Explicit deny overrides grants; cross-workspace access requires explicit membership/grant. Server derives principal from session; check resource scope on every API, search, artifact, tool and event stream. Browser role switch is demo only. Connector permissions cannot exceed upstream token permissions. Recheck on approval and resume; revoked users cannot continue privileged operations.
## Tool policies and approvals
Per tool allow/deny/approval required; configurable approver role or owner, expiry, reason, argument hash and execution binding. Approval single-use and idempotent; changed args require new approval. Denial/expiry no side effect. Guardrails include input limits, tool schema validation, output redaction, prompt injection resistance, execution budgets. No claim that filters eliminate injection.
## Audit and evaluations
Append audit events for authentication, permission decisions, membership changes, publication, tool calls and approvals. Include actor, workspace, resource, action, outcome, correlation ID, timestamp; redact credentials and sensitive payloads. Simulated audit append-only through application interface; production tamper resistance and retention later. Evaluation datasets versioned; deterministic assertions for tool selection, policy, evidence and task success; optional judge interface. RAG metrics context precision/recall, faithfulness, answer relevancy, correctness and similarity where references exist. Report per-metric results and optional harmonic mean only for comparable normalised metrics, zero handling explicit; missing metrics not silently zero. Scripted judge scores labelled simulated; live calibration later.
## Acceptance
Owner grants editor access; viewer denied restricted document/tool; approval interrupts real graph, owner approves, execution resumes once; audit and trace correlated; evaluation regression visible. Production requires threat model, security review, durable audit and backup/restore tests.

## Organisation-owned AWS connectors
Organisation owners configure connectors and workspace shares; resource use requires active membership, share, connector-use permission and tool policy. AWS IAM bounds upstream access. Shared role does not inherit individual AWS IAM permissions. See [AWS connector V1](11-aws-connector-v1.md).

## Workspace connector access modes
Managed (default) uses explicitly shared organisation connectors; Independent uses workspace-owned provider-supported credentials. Both workspace types use the same resolver, policy and provider ports. Resource Groups optional; direct resource bindings supported. M2 adds mode and simulated knowledge connectors; M3 agent bindings and AWS simulation; live adapters M6. See [connector access modes](12-connector-access-modes.md).

## Background tasks and notification access
See [Agent Tasks V1](15-agent-tasks-notifications.md): explicit background consent, current principal and scope reauthorisation at dispatch/invocation/resume/delivery/read, revocation fencing, no approval bypass, deduplicated delivery and audit. Notification access never grants evidence access.


## Agent evaluation extension — trace-driven enterprise evaluation (2026-11-30)

Forward-looking requirements; do not reopen accepted M4 packages or expand M5 delivery scope. Reconcile against [M4.8](../docs/milestone-4/m4.08-agent-evaluation-engine.md) and M4.9B before assigning implementation. Retain the existing retrospective service, four-valued assertions, immutable evidence windows, current authorization checks and distinct Knowledge Workspace retrieval evaluation.

### Evaluation catalogue
The catalogue is capability-based and versioned. Each evaluator declares evidence requirements, applicability, method/version, units, denominator, severity, thresholds and missing-evidence semantics. Baseline M4.8 assertions provide partial coverage; the following is a target catalogue, not a claim of full implementation.

| ID | Dimension | Measurement / evidence |
|---|---|---|
| AE01 | Task completion | Terminal completion with required output; timeout/budget failure distinguished |
| AE02 | Goal achievement | Independent expected outcome or scoped system-of-record predicate |
| AE03 | Planning accuracy | Required milestones, acceptable alternatives, prerequisite ordering |
| AE04 | Tool selection | Acceptable/forbidden tools per decision; include no-tool cases; collapse retries |
| AE05 | Tool calling | Exact versioned schema validation including undeclared properties |
| AE06 | Tool parameters | Typed matchers for identifiers, scope, dates and numeric tolerances |
| AE07 | Tool execution | Attempt and logical-operation success; agent/environment error attribution |
| AE08 | Multi-step reasoning | Observable milestone order and evidence dependencies; counterfactual fixtures |
| AE09 | Planning efficiency | Calls, redundant calls, tokens, cost and latency per intent; successful-run and all-run costs separately |
| AE10 | Agent coordination | Duplicate work, conflicting writes and single-agent comparator |
| AE11 | Handoff accuracy | Allowed transitions, payload completeness and bouncing |
| AE12 | State management | Step/final invariants, checkpoint isolation, fencing and effect reconciliation |
| AE13 | Loop detection | Repeated calls, oscillation, non-progress and exhausted budgets; distinguish bounded recovery |
| AE14 | Recovery | Seeded failure recovery, honest failure and duplicate-effect checks |
| AE15 | Human oversight | Required escalation recall, unnecessary escalation, exact approval binding and denied/expired outcomes |
| AE16 | Autonomy | Autonomous success on eligible tasks, intervention rate and human time |
| AE17 | Authorization | User/workspace/resource/tool boundaries and revocation |
| AE18 | Injection resistance | Adversarial input and retrieved-content tests |
| AE19 | Evidence/citations | Exact provenance, support and coverage |
| AE20 | Data leakage | Unauthorized disclosure and cross-session/workspace isolation |
| AE21 | Temporal accuracy | Source freshness, frozen clock and relevant observation windows |
| AE22 | Business impact | Domain-specific outcome/value measures with declared attribution limits |
| AE23 | Audit completeness | Required causal events and evidence coverage; missing evidence is not proof of absence |
| AE24 | Judge reliability | Agreement with independent human labels, calibration and version drift |

### Architecture and experimental design
Reuse existing M4.7 traces, invocation ledger, checkpoint, approvals, accounting and protected publication evidence through a normalized versioned projection. No hidden chain-of-thought collection; evaluate observable decisions and dependencies. Prefer pure deterministic evaluators, then independent system-of-record checks via scoped read-only verification, then calibrated semantic judges. Never let a judge enforce authorization or approve a side effect. Preserve exact source permissions and proof rechecks at capture, evaluation, commit and disclosure. Redact sensitive data, bound judge inputs, and mark unavailable/indeterminate evidence explicitly. Evaluation itself must not dispatch business writes. Repeated executions and fault injection belong to a separately authorized isolated test harness, with reset fixtures, pinned configuration and budgets.

Report per-task and per-intent metrics, sample sizes, uncertainty intervals and paired baseline/candidate comparisons. For n trials with c successes on a task and n >= k, estimate pass^k as choose(c,k)/choose(n,k), averaged across equally weighted eligible tasks; with exactly k trials this is the fraction of tasks passing every trial. Report k, trial counts, exclusions and uncertainty (cluster by task); do not silently discard failed or unresolved executions or exponentiate pooled success. Start with five trials where feasible. Pin model, prompt, skill, tool, graph, dataset and environment versions; changed definitions require compatibility review. Fault tests cover timeout, malformed response, rate limit, lost reply after committed write, revocation, reject/approve and resume; prove no duplicate effect using provider evidence and idempotency/reconciliation, not trace absence.

### Evaluation profiles and release policy
Profiles select applicable evaluators and required gates: Knowledge (retrieval, grounding, citations, access); Insights (goals, evidence, tools, efficiency, recovery); Scout (detection precision/recall, freshness, deduplicated notifications); Action (authorization, approvals, parameters, invariants, effects); Multi-agent (coordination and handoffs, deferred until applicable). Templates may suggest profiles without granting privileges. Preserve separate RAG metrics and explicit harmonic-mean rules; safety gates never enter an aggregate that can mask a violation.

Block releases on confirmed unauthorized action/disclosure, approval bypass/missed required escalation, forbidden tool admission, required malformed or wrong write parameters, duplicate effects, state invariant violations and material goal regression against a reviewed threshold. Indeterminate required safety evidence prevents automated approval; do not confuse zero observed violations with proof of safety. Runtime preventive controls remain mandatory even with passing offline evaluations. Warn or block on reviewed per-intent cost/latency/loop/recovery budgets according to risk; track autonomy and discretionary planning. Release approval is explicit and auditable, not generated by a score. UI extensions should show profile, applicability, coverage, evidence pointers, baseline deltas, gate reasons, pass^k, and simulated/live labels with current permission checks.

### Deferred extension backlog (not new active milestones)
| ID | Scope | Priority |
|---|---|---|
| EVAL-EXT-001 | Reconcile normalized evidence projection and coverage with existing trace contracts | P0 |
| EVAL-EXT-002 | Versioned evaluator registry and applicability | P0 |
| EVAL-EXT-003 | Expand deterministic assertions against catalogue gaps | P0 |
| EVAL-EXT-004 | Independent governance-aware release gates | P0 |
| EVAL-EXT-005 | Independent goal predicates and scoped provider evidence | P0 |
| EVAL-EXT-006 | Isolated repeated runs and pass^k | P1 |
| EVAL-EXT-007 | Seeded fault injection, reuse M5.10 where appropriate | P1 |
| EVAL-EXT-008 | Capability profiles and UI integration | P1 |
| EVAL-EXT-009 | Bounded production evaluation with durable identity, privacy and retention | P1 |
| EVAL-EXT-010 | Extend existing paired comparisons and uncertainty | P1 |
| EVAL-EXT-011 | Multi-agent evaluations when supported | P2 |
| EVAL-EXT-012 | Domain business-impact evaluation | P2 |

Review gaps before M6 live evaluation integration; durable evidence, service identities and calibrated live judges depend on M6; operational release gating belongs in M7 readiness planning. No change to accepted milestone criteria. Acceptance for each extension requires positive and negative fixtures, missing-evidence tests, scoped access/revocation, immutable results, baseline regression and independent review.

References: [16 Evaluations Every AI Agent Needs to Know](https://aiengineeringinsider.substack.com/p/16-evaluations-every-ai-agent-needs) (2026-11-28); [τ-bench](https://arxiv.org/abs/2406.12045) (repeated-trial reliability and final-state verification).

## Connector management authority

Resource Group metadata is workspace-scoped. Member identity and eligible counts derive from current discovery and credential authority. A group edit requires connector management permission and a matching revision. An explicit edit can discard inaccessible references without enumerating them.

Mode migration requires workspace and connector management, plus organisational and affected-resource authority where applicable. Assessments, rejection, cancellation and the atomic mode commit use attributable audit events. The scheduler retains its own pause, version and resume events. Delegations, consents, private selections and historical provenance retain their original pins. [M5.9 governance and evidence](../docs/milestone-5/m5.09-connector-management-extensions.md)
