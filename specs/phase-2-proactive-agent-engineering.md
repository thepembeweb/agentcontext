# Phase 2 — Proactive Agent Engineering

Status: Deferred roadmap specification; not authorised for implementation. Phase 1 implementation strategy, milestone order, acceptance criteria, contracts and scope remain unchanged. No current milestone depends on this document. Revisit after Phase 1 acceptance and explicit owner approval.

## Objective
Evolve the existing Knowledge, Agents and Governance pillars with reusable proactive capabilities, retaining TypeScript, LangGraph, existing archetypes, skills, gateways and MongoDB persistence direction. No new framework or pillar is required.

## Proposed work packages (not scheduled milestones)

| ID | Capability | Proposed scope |
|---|---|---|
| P2-01 | Attention Gateway | Classify findings by severity, impact, urgency, confidence and policy; deduplicate, escalate, queue, digest or record silently. Mandatory escalations cannot be suppressed by learned preferences. |
| P2-02 | Agent Inbox | Review findings, approvals, clarification requests, reports, artifacts and goal progress; route urgent notifications to chat and approved external channels such as Teams. |
| P2-03 | Persistent memory | Separate procedural skills, semantic facts/preferences and episodic history. Scope memory to organisation, workspace, agent and user; retain provenance, confidence, validity and version history. |
| P2-04 | Feedback and outcomes | Capture edits, approvals, rejections, dismissals and measured business outcomes; silence is ambiguous and must not alone imply consent or durable preference. |
| P2-05 | Dreaming | Scheduled LangGraph jobs extract candidate memories from authorised traces, feedback and outcomes; validate, deduplicate, resolve conflicts, expire stale entries and support review, rollback and deletion. |
| P2-06 | Goal management | Persistent goals, constraints, success criteria, deadlines, budgets, tasks, progress, outcome history and stopping conditions; asynchronous execution and continuous interaction. |
| P2-07 | Progressive autonomy | Observe, recommend, approval-required execution, bounded pre-authorised execution, goal-driven execution. Promotion requires explicit owner authorisation and evidence; no self-granted permissions. |
| P2-08 | Agent-proposed schedules | Policy-controlled recurring or event-driven tasks with quotas, idempotency, cancellation, expiry and audit. |
| P2-09 | Multi-agent orchestration | Coordinate specialised agents toward shared goals with explicit delegation, permissions, budgets and trace correlation. |

## P2-06 — Goal-driven agents (expanded design)

Introduce a proposed Goal-Driven archetype: reactive agents answer questions, Scouts detect changes, and goal-driven agents pursue measurable outcomes across repeated bounded runs. Reuse LangGraph, Insights, Scout and Knowledge capabilities, skills, tool gateway, checkpoints, approvals and audit. Persist goal state separately from run checkpoints in MongoDB. No new connector is required for the initial read-only pilot.

### Goal lifecycle and execution
Version objective, owner, workspace, connector/resource scope, baseline, metric definitions and aggregation windows, success criteria, sustained success period, deadline, evaluation cadence, cost/action budgets, allowed capabilities, approval policy and stopping conditions. Track evidence provenance, plans, tasks, blockers, action ledger references and verified outcomes. States: draft, active, waiting for approval, blocked, paused, achieved, expired, cancelled, failed. Maintenance goals may continue monitoring under explicit policy; finite goals stop. Missing or stale evidence is unknown, never success.

Each bounded scheduled/event-triggered graph run observes, evaluates progress, plans/replans, executes authorised actions through the gateway, verifies outcomes and persists state. Use leases, idempotency, bounded retries, cooldowns and deduplication. Revalidate permissions; pause on revoked access, exhausted budgets or policy conflicts. Goal edits create a new revision and invalidate incompatible pending plans/approvals. Escalate blockers through the Attention Gateway and Inbox.

### Candidate agents
| Agent | Example objective | Connector scope |
|---|---|---|
| Lambda Reliability | Sustain error and latency improvements | AWS; optional Jira, Git, Confluence |
| AWS Cost Optimisation | Reduce spend without degrading reliability | AWS cost tools; optional Jira, Confluence |
| Knowledge Quality | Keep service documentation accurate and current | Git, Confluence, Jira |
| Sprint Delivery | Reduce blocked work and improve predictability | Jira, Git, Confluence |
| Engineering Security | Resolve critical vulnerabilities within SLA | Git, Jira, AWS; requires vulnerability evidence/scanning tools |

Validate actual tool coverage and permissions before activation. Connector-specific writes require implemented, authorised tools; these examples do not assert current functionality.

### Initial pilot — Lambda Reliability Goal Agent
Illustrative configuration: one AWS account, selected regions/functions, 30-day deadline, evaluation every 30 minutes, error rate <= 0.5% and P95 duration <= 800 ms sustained for seven days. Define minimum invocation volume, aggregation windows and per-function versus fleet metrics before activation. Track throttling, cost and incident status as secondary indicators/constraints. Lambda Scout supplies observations; Lambda Insights investigates metrics/logs/configuration; Knowledge retrieval supplies runbooks. Optional Git/Jira provide deployment and incident context. Recommend remediation, track human-approved actions and verify subsequent metrics against baseline; do not infer causality from metric changes alone. Optional Jira creation is policy-gated. Infrastructure mutation is excluded from the initial pilot.

### Goal management UI
Templates, scope and metric configuration, baseline/target/current values, evidence freshness, progress timeline, plans/tasks, approval queue, budgets, blockers, action/outcome history, pause/resume/cancel and final outcome report. Distinguish measured progress from estimates. Integrate P2-01, P2-02 and P2-04.

### Deferred delivery subpackages
| ID | Scope |
|---|---|
| G1 | Goal definition and lifecycle |
| G2 | Persistent goal state, revisions and history |
| G3 | Deterministic success criteria and evidence evaluation |
| G4 | Bounded Goal-Driven LangGraph archetype and scheduling |
| G5 | Adaptive planning, replanning and stopping policies |
| G6 | Lambda Reliability pilot |
| G7 | Goal Management UI and Inbox integration |
| G8 | Goal-level evaluation, governance and hardening |
| G9 | Multi-goal coordination, aligned with P2-09 |

These are proposed Phase 2 subpackages, not Phase 1 milestones. G9 requires shared-resource arbitration and budget allocation; multi-agent orchestration is not a prerequisite for the pilot.

### Acceptance and evaluation
Test sustained versus transient success, missing evidence, failed remediation, duplicate triggers, restart recovery, stale revisions, revoked permissions, approval expiry, budget/deadline exhaustion, cancellation and conflicting goals. Compare with Scout-only baseline: attainment rate, time to attainment, sustained attainment, verified improvement, cost per achieved goal, intervention rate, unnecessary actions and policy violations. Require zero unauthorised actions in acceptance scenarios. Use simulated fixtures before a separately approved read-only production pilot.

## Agent capability taxonomy (cross-cutting Phase 2 design)

Agent models describe different aspects of behaviour, not mutually exclusive runtime types. Classify declarative agent profiles along six independent dimensions. Retain existing TypeScript/LangGraph archetypes, skills and tools; do not introduce a separate behaviour library or an archetype for every label. This taxonomy is a deferred design aid, not a change to Phase 1 profile contracts.

| Dimension | Proposed values |
|---|---|
| Activation | On demand, scheduled, event-driven, agent-initiated |
| Objective | Answer, monitor, achieve goal, optimise, discover, assess/enforce policy, advise, elicit knowledge |
| Execution strategy | Single-step, structured workflow, adaptive planning, simulation |
| Collaboration | Single agent, supervisor, delegation, multi-agent |
| Learning | Static, feedback-driven, persistent memory, governed dreaming |
| Autonomy | Observe, recommend, approval-required execution, bounded pre-authorised execution |

Activation is not authority; an event or goal cannot grant permissions. Learning does not modify policy or tool permissions. Conversational interaction is an interaction pattern that can support multiple objectives. Policy enforcement remains deterministic at the gateway; an agent may assess or propose changes but cannot override mandatory controls.

### Model catalogue and indicative priorities
P1/P2/P3 below are relative Phase 2 design priorities, not new scheduled milestones or authorisation to implement. Existing work packages remain the delivery structure.

| Model | Description and illustrative AgentContext example | Priority / alignment |
|---|---|---|
| Reactive | Respond to a request: Lambda Insights | Existing foundation |
| Proactive | Detect important changes and initiate engagement: Lambda Scout | Existing foundation; P2-01/02/08 |
| Goal-driven | Pursue measurable outcomes: Lambda Reliability | P1; P2-06 |
| Workflow-driven | Execute a structured process with bounded AI decisions: Incident Resolution | P1; reuse LangGraph and skills |
| Event-driven | Respond to external events: merged-PR documentation impact analysis | P1; existing triggers/P2-08 |
| Learning-driven | Improve decisions from validated feedback: adaptive Scout digests | P1; P2-03/04/05 |
| Policy-driven | Assess compliance and propose remediation: Cloud Governance | P1; governance/P2-07 |
| Utility-driven | Optimise competing objectives: Lambda cost/performance optimisation | P2; P2-06/07 |
| Exploratory | Discover patterns and test hypotheses: Engineering Intelligence | P2; Insights/Knowledge capabilities |
| Collaborative | Delegate and consolidate specialised investigations: AWS Operations Coordinator | P2; P2-09 |
| Advisory | Recommend options for human decisions: AWS Architecture Advisor | Reusable interaction/objective pattern |
| Conversational | Elicit knowledge through adaptive dialogue: Developer Interview | Reusable interaction pattern |
| Simulation-driven | Compare hypothetical outcomes before action: Capacity Planning | P3; evidence-backed decision support |

Classical AI models (simple reflex, model-based reflex, goal-based, utility-based and learning agents) provide conceptual foundations; the modern catalogue above is a practical product taxonomy rather than a canonical academic classification.

### Example profile mappings
| Dimension | Lambda Insights | Lambda Scout | Lambda Reliability (proposed) |
|---|---|---|---|
| Activation | On demand | Scheduled | Scheduled/event-driven |
| Objective | Answer | Monitor | Achieve goal |
| Execution | Adaptive investigation | Workflow/adaptive | Adaptive planning |
| Collaboration | Single | Single | Single initially; optional delegation later |
| Learning | Static initially | Feedback-driven later | Outcome-driven later |
| Autonomy | Observe/recommend | Observe/notify | Recommend/approval-required |

A future agent may combine event-driven activation, goal pursuit, utility optimisation, learning and delegation under approval-based autonomy. Validate combinations against actual runtime and connector capabilities; unsupported combinations must be rejected rather than silently enabled.

### Utility-driven and simulation-driven decision support
For Lambda optimisation, compare candidate configurations using evidence-backed cost, latency, reliability and operational safety scores. A proposed weighted utility function is the sum of normalised criterion scores multiplied by nonnegative weights normalised to sum to one. Reject zero-total weights and candidates violating mandatory constraints before ranking; never trade away security, compliance or hard reliability requirements for a higher score. Record metric definitions, evidence windows, uncertainty, weights, assumptions and rationale. Use historical measurements or controlled benchmarks; distinguish estimates from observed outcomes. Require human approval for infrastructure changes and verify outcomes after approved changes. Simulation is advisory unless separately authorised; do not treat hypothetical improvements as verified goal progress.

### Governance, UX and evaluation implications
Expose capability dimensions in agent catalogue filters and future profile/template configuration, with clear defaults, compatibility validation and permission previews. Keep nontechnical builder templates simple; advanced configuration is optional. Reuse tool gateway, approval, audit, budget, scheduling and memory controls. Evaluate by model: workflow completion and branch correctness; event deduplication and timeliness; policy violation detection and false positives; utility ranking quality and constraint satisfaction; exploratory evidence quality; simulation calibration; delegation correctness and budget isolation; learning effectiveness and memory safety. Test incompatible profiles and policy bypass attempts. Candidate examples use existing AWS, Jira, Confluence and Git connector scope where supported; additional tool coverage (e.g. billing, benchmarks or write operations) must be verified before use.

## Governance and context assembly
Organisation policy overrides conflicting workspace policy, agent configuration and personal preferences. Memory is data, not authority; current verified source facts take precedence over stale recollections. Enforce access at retrieval and output boundaries, including shared conversations and background jobs. Organisation/workspace memory changes require authorised review; personal memory is user-inspectable and editable. Preserve tool gateway, approval, audit, retention and deletion requirements. Treat retrieved content as untrusted; prevent memory poisoning and cross-user leakage. Critical escalation rules are deterministic and fail closed where appropriate.

## Evaluation
Measure goal achievement, business outcome effectiveness, notification precision/recall/F1, useful silence (true-negative rate), missed critical events, intervention rate, approval acceptance, memory precision/conflicts, longitudinal learning effectiveness, autonomy violations and cost per achieved goal. Use labelled scenarios and outcome windows; compare against a fixed baseline, report sample sizes and penalise missed critical incidents more heavily. Test memory isolation, poisoning, stale/conflicting memories, schedule duplication, budget exhaustion and policy bypass.

## Illustrative pilot
Lambda Scout detects a checkout error spike; Attention Gateway escalates immediately, queues nonurgent findings for review and records routine observations. Lambda Insights investigates through existing tools. Approved recommendations are tracked against latency, errors and cost. Dreaming may propose a scoped memory from repeated validated outcomes, never silently alter escalation policy. All examples are future design, not current functionality.

## Suggested sequencing after Phase 1
1. Attention Gateway and Inbox, feedback/outcome instrumentation.
2. Scoped memory and governed dreaming.
3. Goal management and policy-controlled scheduling.
4. Progressive autonomy and multi-agent orchestration.

Before implementation, review existing Phase 1 capabilities, define contracts, data model, threat model, UX and acceptance criteria; approve a separate Phase 2 delivery plan. No production changes, dependency upgrades or Phase 1 reprioritisation are implied.

## Source
Sydney Runkle, LangChain, [Proactive Agent Engineering](https://www.youtube.com/watch?v=cjiIvQqN5eI): proactive primitives (01:36–06:18), memory and dreaming (07:39–13:53), attention and UX (13:53–16:54), autonomy (16:58–18:25), memory governance Q&A (20:00–28:57). AgentContext-specific architecture and work packages are proposed adaptations.
