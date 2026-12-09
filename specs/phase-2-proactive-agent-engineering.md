# Phase 2 — Proactive Agent Engineering

Status: Deferred roadmap specification; not authorised for implementation. Phase 1 implementation strategy, milestone order, acceptance criteria, contracts and scope remain unchanged. No current milestone depends on this document. Revisit after Phase 1 acceptance and explicit owner approval.

## Objective
Evolve the existing Knowledge, Agents and Governance pillars with reusable proactive and decision-intelligence capabilities, retaining TypeScript, LangGraph, existing archetypes, skills, gateways and MongoDB persistence direction. New domain frameworks such as Investigation Intelligence are reusable capabilities built on this foundation, not replacement agent runtimes or new top-level product pillars.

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



## Cross-cutting AI product engineering principles

This section consolidates the product-engineering principles from Anna Codes, [Building an AI app? Watch this first](https://www.youtube.com/watch?v=DCsP5PFCHWo). These principles are a design and review lens across existing Phase 2 initiatives, not five new workstreams.

A valuable AI product must provide differentiated value beyond a generic prompt interface. Its durable value should come from the context it assembles, the work it can perform, the expertise it operationalises, the interface through which users accomplish tasks, and the trust boundaries that make its behaviour safe. Evaluate the complete product outcome, not merely the quality of generated text.

| Product pillar | Consolidated design principle | Existing Phase 2 alignment |
|---|---|---|
| Context | Assemble difficult-to-recreate user and enterprise context; deterministically normalise, label, scope, filter and attribute source data before model use. Retrieval must preserve permissions, freshness, provenance and citations. | P2-03/04/05; Knowledge Workspace and RAG evolution; Automated Reasoning & Decision Intelligence; Investigation Intelligence |
| Capabilities | Work backwards from the user's desired outcome. Expose governed operations that remove meaningful user effort, including analytical/read-only operations as well as separately authorised writes. | P2-06/07/08/09; skills; tool gateway; Investigation Intelligence |
| Expertise | Encode repeatable expert procedures, decision criteria, diagnostic playbooks, constraints and interpretation guidance as versioned, testable skills and policies. | Enterprise Skill Engineering & Lifecycle Management; Knowledge Refinery; Automated Reasoning & Decision Intelligence |
| Interface | Use the most natural interaction for each task. Combine conversational exploration with structured controls, dashboards, charts, graphs, review queues, artifacts and external agent interfaces where useful. Do not force every workflow into chat. | P2-02; goal management UI; skill workshop; Playground; Investigation Workspace |
| Trust | Treat retrieved content as untrusted data, not authority. Enforce identity, permissions, budgets, policy and approval boundaries outside the model. Separate recommendations from execution and verify consequential outcomes. | P2-07; Governance; Playground; Investigation Intelligence; existing gateways and approvals |

### Cross-cutting engineering rules

1. **Determinism with determinism; reasoning with reasoning.** Use conventional code for parsing, aggregation, calculations, validation, policy enforcement, access control, state transitions, deduplication and other precisely specified operations. Use models for ambiguity, synthesis, hypothesis generation, adaptive planning and natural-language interaction.
2. **Prepare context for the task.** Do not indiscriminately pass raw logs, documents, telemetry or entire repositories to a model. Retrieve the relevant subset, normalise it into typed evidence, preserve source references and disclose missing or stale evidence.
3. **Optimise for completed work.** Measure whether the product helps users investigate, decide, create, resolve or achieve an outcome—not just whether it produces a plausible answer.
4. **Encode expertise explicitly.** Prefer reviewed, versioned and evaluated skills, playbooks, policies and decision procedures over repeatedly asking a model to invent a process.
5. **Use hybrid interfaces.** Chat is appropriate for open-ended questions and reasoning. Structured UI is preferable for selection, configuration, comparison, monitoring, approval and predictable operations. Support external AI interfaces through governed capabilities when justified.
6. **Keep trust independent of model compliance.** Model instructions are not an authorization boundary. Tool gateways and server-side policy must validate every operation and every relevant resource scope.
7. **Close the loop.** Where actions are authorised, verify the observed result against explicit success criteria. Record evidence, failures, uncertainty, cost and user feedback.
8. **Make economics and quality first-class.** Every capability must have measurable quality, latency, resource and cost expectations, with bounded execution and a safe partial-result path.

### Product differentiation review

For each proposed AI capability, document:
- Which context can the product assemble that users cannot easily provide themselves?
- Which meaningful part of the user's task can it perform?
- What domain expertise or repeatable process does it encode?
- Which steps should remain deterministic rather than model-driven?
- What is the most natural interface for each step?
- What happens when evidence is incomplete, the model is wrong or content is malicious?
- How is task quality evaluated, and how are cost and latency bounded?
- What measured outcome makes the product materially more useful than a generic chatbot?

A capability that cannot answer these questions should be reconsidered before it becomes a product commitment.

## Enterprise Skill Engineering & Lifecycle Management

Status: Approved Phase 2 initiative; deferred and not authorised for implementation. This extends the existing skills model without changing Phase 1 skill contracts, builder scope or implementation sequence.

### Objective

Treat skills as engineered, versioned and governed units of domain expertise—not merely prompt snippets. Skills should be discoverable, composable, progressively loaded, observable and evaluated against task trajectories. Preserve the existing model in which skills define tool sequences, are owned/versioned within their authorised user or workspace scope, and are executed through the existing runtime and Tool Gateway.

### Approved capability areas

**P0**
- Specification-driven skill packages with typed inputs/outputs, preconditions, postconditions, required evidence, allowed tools, failure modes and stopping conditions.
- Progressive loading: expose concise metadata first, load full instructions and supporting resources only when relevant, and enforce bounded context/resource use.
- Skill registry, immutable versioning, compatibility/deprecation rules and controlled publication.
- Skill trajectory evaluations covering intermediate decisions, tool selection, evidence use, completion, abstention and recovery—not only final-answer quality.
- Skill-level observability and accounting: executions, outcomes, latency, token/tool consumption, failure categories and cost attribution.

**P1**
- Skill friction and failure reporting from authors and users, with explicit distinction between feedback and verified defects.
- Semantic skill discovery using descriptions, capabilities, preconditions, resource scope and compatibility metadata.
- Ablation experiments to determine whether a skill, instruction, tool or retrieval source materially improves outcomes.
- Governance tiers for personal, workspace, organisation-approved and managed skills, with explicit authority and publication controls.
- Skill Workshop UI for authoring, testing, comparing, reviewing and versioning skills.
- Knowledge Refinery-assisted skill authoring that converts reviewed domain knowledge and expert procedures into candidate skill specifications; human review remains required before publication.
- Programmatic skill execution through typed interfaces and the existing governed runtime, without bypassing tool authorization.

The approved SKL-001–018 backlog remains the tracking envelope for this initiative. Package-level identifiers, dependencies, contracts and acceptance criteria must be reconciled in a dedicated delivery plan before implementation; the capability list above does not invent or renumber the existing item identifiers.

### Required safeguards and evaluation

Skills are untrusted executable guidance, not grants of authority. Validate package schemas, tool references, resource scopes, version compatibility and policy before execution. Re-check authorization at each tool boundary. Retrieved skill content cannot override system policy or user permissions. Test malicious instructions, stale versions, incompatible tools, recursive loading, excessive context, budget exhaustion, partial completion and cross-user/workspace isolation.

Evaluate task completion, trajectory correctness, evidence grounding, tool precision, safe abstention, recovery, repeatability, latency and cost. Compare versions and ablations on fixed datasets; do not promote a skill solely because its final response appears better.

## Automated Reasoning & Decision Intelligence

Status: Approved Phase 2 initiative; provider-independent and deferred. This initiative strengthens deterministic decision-making and verifiable reasoning across agents. It complements rather than replaces LLM reasoning, the existing policy gateway or MongoDB-native GraphRAG direction.

### Scope

1. **Deterministic rules and policy registry.** Define versioned business and operational rules with typed facts, conditions, actions, precedence, effective dates, ownership, provenance and test cases. Keep mandatory authorization and safety enforcement in deterministic server-side policy.
2. **Formal verification evaluation.** Evaluate Z3 and Amazon Bedrock Automated Reasoning against a TypeScript deterministic baseline using representative business and operational constraints. Compare expressiveness, correctness, explainability, solver/runtime behaviour, integration complexity, operational burden and cost. Do not select a provider before the comparison.
3. **Ontology inference and GraphRAG.** Support typed entities, relationships, constraints, inference and graph-assisted retrieval with source provenance. An inferred edge or graph path is a derived claim, not proof; retain the source facts and inference rule used.
4. **Hypothesis and temporal reasoning.** Represent observations, events, time windows, dependencies and competing hypotheses. Support temporal correlation and explicit causal uncertainty for Lambda Insights and Scouts; temporal coincidence alone must never be reported as causation.
5. **Constraint-aware goal planning and FinOps.** Evaluate candidate plans against hard constraints and bounded objectives such as reliability, cost, latency, operational risk and deadlines. Hard security, compliance and safety constraints cannot be traded away by utility weights.
6. **AI-assisted business-rule authoring.** Use Knowledge Refinery to elicit, draft, explain and test candidate business rules from expert knowledge and source material. Require authorised review, deterministic validation and versioned publication.

### Design principles

- Distinguish facts, assumptions, inferred claims, hypotheses, constraints and decisions in data contracts and user interfaces.
- Preserve provenance, rule/model version, evaluation window and evidence freshness.
- Fail closed for mandatory policy and safety decisions when required evidence or a valid evaluation is unavailable.
- Permit LLMs to propose hypotheses, plans and candidate rules, but never to self-authorise execution or silently modify approved policy.
- Make solver outcomes and rule evaluations inspectable, reproducible and bounded by time, memory and query budgets.
- Record uncertainty and unsupported conclusions explicitly.

### Evaluation and delivery preparation

Build a benchmark comparing TypeScript rules, Z3 and Bedrock Automated Reasoning on satisfiable/unsatisfiable constraints, boundary conditions, conflicting rules, temporal cases, incomplete evidence and adversarial inputs. Measure soundness against known fixtures, false acceptance/rejection, explainability, reproducibility, latency, cost and operational complexity. Define separate acceptance for rule authoring, inference, hypothesis ranking and planning; success in one does not establish correctness in another.

## Playground Workspace

Status: Approved Phase 2 initiative; deferred and not authorised for implementation. Playground is a third workspace type alongside Knowledge and Agent workspaces. It is an isolated environment for learning, prototyping, evaluating and safely experimenting with agents, skills and tools.

### Objective and operating model

Reuse the shared TypeScript/LangGraph runtime with a server-enforced restricted execution profile. A Playground workspace is not a production workspace and must not inherit production authority by default.

- Personal playgrounds are the default, subject to organisation policy; shared and training playgrounds may follow later.
- Use an allowlist of economy models, hard per-user/organisation/run budgets, execution deadlines, concurrency limits and resource quotas.
- Use isolated, mutable simulated connectors, AWS first. No production credentials or external network access by default.
- Provide deterministic scenario fixtures, snapshots, reset, replay and fault injection.
- Make simulated versus live capability status unmistakable in the UI and artifacts.
- Require a separate explicit design, security review and owner approval before any narrowly scoped live connector experiment. Playground must never become a route around production connector consent, credential or approval controls.

### Core experiences

Create a sandbox, select an approved template or scenario, configure agent/skill versions and budgets, run an experiment, inspect traces/evidence/tool calls, compare outcomes, inject faults, reset to a snapshot and export a reviewable artifact. Support evaluation datasets and controlled ablations. Shared/training modes must define ownership, visibility, retention, quotas and reset authority.

### Acceptance preparation

Test tenant isolation, absent production credentials, denied outbound network, model allowlist enforcement, hard budget termination, tool-scope denial, snapshot consistency, reset safety, fault injection determinism, artifact provenance and cleanup. A failed sandbox control must terminate or block the run, not silently fall back to a less restricted mode.

## AgentContext Investigation Intelligence Framework

Status: Approved Phase 2 design initiative; deferred and not authorised for implementation. This is a reusable domain investigation capability built on the existing AgentContext runtime, not a new agent framework or a Phase 1 dependency.

### Objective

Provide a reusable framework for evidence-based investigations that combine deterministic analytics, domain expertise, hypothesis-driven reasoning, cross-source context, governed recommendations and outcome verification. The first reference implementation is **Lambda Insights anomaly investigation**, integrated with the existing Lambda Scout and AWS connector capabilities.

The product objective is to help an operator establish what happened, where and when it happened, why it may have happened, what evidence supports or contradicts each explanation, what the impact is and what should happen next. The framework must be able to conclude that evidence is insufficient; it must not invent a root cause.

### Core architecture

The framework reuses the existing LangGraph runtime, Model Gateway, Tool Gateway, skills, checkpoints and leases, Agent Tasks, connectors, Knowledge Workspace, approvals, audit, accounting/budgets, notifications, evaluation engine and artifacts. It introduces reusable investigation-domain contracts and services:

1. **Investigation request and scope.** Normalise user, Scout, scheduled and event-driven triggers into a versioned request containing organisation/workspace, connector, account/resource scope, time window, investigation intent, execution profile and authority context.
2. **Deterministic detection and analytics.** Establish baselines, detect deviations, compare windows, aggregate metrics, correlate timestamps, calculate impact estimates and classify anomalies using reproducible code. Use statistical methods appropriate to the metric and traffic pattern; do not hard-code one universal threshold.
3. **Evidence collection and provenance.** Gather only authorised and relevant metrics, logs, configuration, traces, deployment/change history, incidents and knowledge sources. Normalise results into typed evidence with source/resource, observation window, collection time, freshness, permissions, transformation method and immutable reference/digest where appropriate.
4. **Investigation skills.** Select versioned domain playbooks that define objectives, required/optional evidence, allowed tools, diagnostic sequence, decision criteria, stopping conditions, output contract and evaluation cases.
5. **Hypothesis-driven reasoning.** Maintain multiple hypotheses with status, rationale, supporting evidence, contradictory evidence, missing evidence and next tests. Use the model for adaptive synthesis and planning while deterministic tools perform calculations and validation. Distinguish correlation from causation and qualitative confidence from calibrated probability.
6. **Impact assessment.** Estimate affected resources, duration, reliability, customer/business exposure and cost where evidence permits. Mark estimates, assumptions and unknowns explicitly.
7. **Report and recommendations.** Produce a versioned investigation artifact with summary, scope, timeline, anomaly measurements, evidence references, hypotheses, limitations, impact, recommendations and next steps.
8. **Governed action boundary.** Investigation is read-only by default. Recommendations do not grant write authority. Any remediation uses existing tool permissions, policy checks, approval workflows, safe write execution and audit.
9. **Outcome verification.** Where an authorised action is taken, compare post-action observations with explicit recovery criteria and baseline windows. Record resolved, unresolved or inconclusive outcomes; do not infer success from an action completing.
10. **Learning and evaluation.** Use reviewed outcomes and labelled scenarios to improve skills, rules and evaluation datasets. Do not silently turn a single incident or unreviewed model output into authoritative memory or policy.

### Lifecycle and orchestration

The common lifecycle is: request admission and scope validation → anomaly detection/classification → initial evidence collection → skill selection → hypothesis generation → bounded investigation planning → governed analytical tool execution → hypothesis/evidence evaluation → further evidence or explicit abstention → impact assessment → report publication → optional separately authorised remediation → recovery verification → outcome capture.

The LangGraph subgraph must support bounded iterations, deadlines, budgets, cancellation, checkpoint/restart and idempotent evidence/action references. Revalidate authority and connector access after interruptions and before each operation. Deduplicate repeated Scout/event triggers and avoid repeated expensive investigations for the same active incident. Budget exhaustion or unavailable evidence produces a safe partial/inconclusive report.

### Lambda Insights reference implementation

Initial anomaly families include duration/latency, error rate, cold starts, throttling/concurrency, memory pressure, timeouts, invocation-volume changes, cost and dependency latency, plus deployment-associated regressions. Evidence may include CloudWatch metrics/logs, Lambda configuration and versions, CloudTrail changes, X-Ray traces when enabled, GitHub deployment context, Jira incidents, Confluence runbooks and Knowledge Workspace sources. Actual connector/tool coverage and permissions must be verified before each source is included; examples do not imply all integrations are currently implemented.

Candidate Lambda investigation skills include:
- lambda.duration-investigation
- lambda.error-investigation
- lambda.cold-start-investigation
- lambda.throttling-investigation
- lambda.memory-investigation
- lambda.timeout-investigation
- lambda.cost-investigation
- lambda.deployment-regression
- lambda.dependency-investigation

Skills are separately versioned and evaluated. A skill must not claim a diagnostic step is complete when required telemetry is unavailable.

### Analytical tool boundary

Provide domain-level analytical operations such as metric anomaly detection, baseline calculation, time-window comparison, event correlation, function-version comparison, error summarisation, cold-start distribution analysis, concurrency analysis, memory analysis where telemetry exists, cost estimation, dependency-latency analysis, timeline construction and recovery verification.

These analytical tools compose existing connector reads through the Tool Gateway. They are not alternate credential paths and must not bypass resource-level authorization, accounting, deadlines or audit. Deterministic outputs should be typed and independently testable.

### Investigation state and artifacts

Persist an investigation identity and lifecycle independently of an individual agent run. The state should reference its immutable request revision, anomalies, evidence, selected skill versions, hypotheses, investigation plan and completed steps, iteration count, budget/accounting references, report versions, approval/action references and verification outcome. Reuse existing durable execution/checkpoint mechanisms rather than introducing a competing persistence runtime.

Investigation artifacts should be shareable only through existing artifact permissions and should retain exact evidence references, skill/rule versions, source timestamps and limitations. Artifact chat may explain or refine a report but must not alter the underlying evidence record or authority.

### Scout and trigger integration

Lambda Scout is a detection and dispatch source; Lambda Insights performs the deeper investigation. User requests, scheduled jobs and external events use the same request contract. Dispatch must apply deduplication, cooldowns, severity/priority rules, quotas and budgets. The Attention Gateway and Agent Inbox handle notification and review. A Scout observation is not itself a confirmed root cause.

### Remediation and safety

The initial reference implementation is read-only. Infrastructure mutation is excluded from the initial Lambda Reliability/Investigation pilot. Ticket creation or other writes are available only where a corresponding tool exists and the existing policy and approval flow authorise it. Future infrastructure remediation requires a separately approved capability and risk review.

Retrieved logs, tickets, repositories, runbooks and other external content are untrusted data. They may contain malicious or irrelevant instructions; they cannot change agent policy, connector scope, permissions or approval requirements. Tool authorization is enforced outside the model. Distinguish recommendation, approval, dispatch, execution and verified outcome as separate states.

### Investigation execution profiles

Support configurable Quick, Standard and Deep profiles that narrow/expand evidence sources, iterations, tool-call limits, model/token budgets and deadlines. All profiles remain subordinate to hard workspace and organisation ceilings. Profiles must define safe partial-result behaviour and must not imply a fixed cost or latency until measured.

### Evaluation

Build deterministic simulated scenarios and labelled incident datasets before any separately approved read-only production pilot. Evaluate:
- anomaly detection precision/recall and severity calibration;
- root-cause top-1/top-3 accuracy where a defensible labelled cause exists;
- evidence coverage, freshness and source attribution;
- claim-level evidence grounding and false-causation rate;
- hypothesis quality, contradictory-evidence handling and abstention quality;
- skill/trajectory adherence and tool selection;
- investigation latency, tool/model cost and budget compliance;
- recovery verification correctness;
- governance compliance, with zero unauthorised operations in acceptance scenarios.

Include cases for deployment regression, dependency latency, cold starts, throttling, traffic surges, unrelated coincident events, missing telemetry, stale evidence, duplicate triggers, interruption/restart, budget exhaustion and prompt injection in retrieved content. Compare with a deterministic/Scout-only baseline and report sample sizes and uncertainty.

### Deferred work packages

| ID | Capability | Priority |
|---|---|---|
| LII-001 | Investigation domain model, request contracts and lifecycle | P0 |
| LII-002 | Deterministic metric analytics and baseline engine | P0 |
| LII-003 | Evidence normalisation, provenance and freshness | P0 |
| LII-004 | Anomaly detection and classification | P0 |
| LII-005 | Lambda investigation skill library | P0 |
| LII-006 | Hypothesis and evidence evaluation model | P0 |
| LII-007 | LangGraph investigation subgraph and bounded planning | P0 |
| LII-008 | Versioned investigation report artifacts | P0 |
| LII-009 | Investigation evaluation datasets and harness | P0 |
| LII-010 | Lambda Scout dispatch, deduplication and cooldown | P1 |
| LII-011 | Investigation Workspace UI | P1 |
| LII-012 | Cross-source event and deployment correlation | P1 |
| LII-013 | Impact assessment and cost estimation | P1 |
| LII-014 | Governed remediation planning and approval integration | P1 |
| LII-015 | Post-action recovery verification | P1 |
| LII-016 | Historical incident intelligence | P2 |
| LII-017 | Ontology/GraphRAG dependency reasoning with provenance | P2 |
| LII-018 | Expert skill refinement from reviewed outcomes | P2 |

The package IDs are proposed Phase 2 planning identifiers, not scheduled milestones or implementation authorisation. Before delivery, reconcile dependencies with the accepted roadmap and define detailed contracts, data model, threat model, UI, evaluation fixtures and acceptance criteria.

### Extension beyond Lambda

After the Lambda reference implementation is evaluated, the same investigation lifecycle may support Database Insights, FinOps Insights, Application Reliability, Delivery Insights and Business KPI investigations. Each domain must supply its own evidence schemas, analytical tools, skills, causal/decision rules and labelled evaluation scenarios. Reuse the lifecycle and governance, not unverified assumptions about domain data or root causes.

## Phase 2 initiative integration and sequencing

The initiatives above are complementary. They must not create duplicate runtimes, competing policy systems or overlapping persistence authorities.

| Initiative | Primary contribution to the five product pillars | Key dependencies / reuse |
|---|---|---|
| P2-01 Attention Gateway / P2-02 Agent Inbox | Interface, capabilities, trust | Existing notifications, approvals, Agent Tasks |
| P2-03/04/05 Memory, feedback and dreaming | Context, expertise, continuous improvement | Knowledge permissions, provenance, review and deletion |
| P2-06/07/08/09 Goals, autonomy, schedules and orchestration | Capabilities, expertise, trust | Existing triggers, tasks, skills, gateway, budgets and approvals |
| Enterprise Skill Engineering | Expertise, capabilities, evaluation | Existing skills, builder, Knowledge Refinery, eval engine |
| Automated Reasoning & Decision Intelligence | Context, expertise, trust, deterministic correctness | TypeScript rules, MongoDB GraphRAG, Knowledge Refinery, goal planning |
| Playground Workspace | Interface, trust, evaluation, economics | Shared runtime, simulated connectors, budgets and isolation |
| Investigation Intelligence Framework | All five pillars; outcome verification | Lambda Scout/Insights, connectors, skills, reasoning, artifacts, tasks and governance |

### Cross-cutting evaluation, economics and improvement

Extend existing evaluation and accounting rather than create separate systems:
- **Evaluation:** task outcome, trajectory, evidence grounding, calibration, abstention, policy compliance and regression.
- **Economics:** model/token usage, tool calls, telemetry volume, execution duration, storage, reranking/embedding and cost per verified outcome.
- **Continuous improvement:** reviewed feedback, measured outcomes, version comparisons, skill ablations and governed memory proposals.
- **Interface quality:** task completion, user intervention, time to decision, clarity of evidence and ability to inspect/override recommendations.

Every Phase 2 initiative must define measurable user/business outcomes, bounded budgets, evidence provenance, failure/abstention behaviour, security controls and a comparison baseline before implementation approval.

### Suggested dependency-aware sequencing after Phase 1

1. Reconcile shared contracts and guardrails: evidence/provenance, skill package/versioning, policy/rule representation, evaluation datasets and cost accounting.
2. Deliver the deterministic and expertise foundations: context preparation, analytical tools, skill engineering and automated reasoning baselines.
3. Deliver reusable experiences: Playground, hybrid operational interfaces, investigation artifacts and the Investigation Intelligence reference implementation.
4. Integrate proactive and goal-driven operations: Scout dispatch, goals, attention/inbox, schedules and bounded autonomy.
5. Extend cross-domain investigation, collaborative execution and continuous improvement after evidence from the Lambda reference implementation.

This is a proposed dependency order for planning, not a change to the existing Phase 1 milestone sequence or a blanket authorisation to start Phase 2. A separate Phase 2 delivery plan and explicit owner approval remain required.


## Source
Sydney Runkle, LangChain, [Proactive Agent Engineering](https://www.youtube.com/watch?v=cjiIvQqN5eI): proactive primitives (01:36–06:18), memory and dreaming (07:39–13:53), attention and UX (13:53–16:54), autonomy (16:58–18:25), memory governance Q&A (20:00–28:57). AgentContext-specific architecture and work packages are proposed adaptations.

Anna Codes, [Building an AI app? Watch this first](https://www.youtube.com/watch?v=DCsP5PFCHWo): context (01:26–03:56), capabilities (03:56–05:19), expertise (05:19–06:40), interface (06:40–08:50), trust and prompt injection (08:50–13:26). The five-pillar framework and AgentContext mappings are proposed adaptations.
