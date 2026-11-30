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
