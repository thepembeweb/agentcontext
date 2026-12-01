# Agent framework specification
## Composition
Real LangGraph JS graphs shared across simulated and real runtimes. Declarative profiles reference versioned archetypes, skills, tools, model configuration, policies and knowledge scopes. Archetypes: investigator, knowledge, interview, scout, workflow. Behaviors deferred; MCP optional. User-specific skills may have separate versions; pin versions on execution. Templates for no-code builder; guided AI skill authoring produces reviewable drafts. Programmatic tool execution deferred.
## Runtime
Graph state includes execution ID, principal reference, workspace, messages, plan, tool results, evidence references, budget, status and artifact references. Validate structured inputs/outputs; bound loops, tool calls, retries and time. Graph nodes: authorize, plan, retrieve/execute tools, assess evidence, replan or clarify, synthesize, persist. Tool gateway checks current permission and policy on every invocation, validates args/results, redacts secrets, records trace. Write tools require configured approval; use LangGraph interrupt and checkpoint/resume. Reauthorize on resume; side effects idempotent because interrupted nodes may replay. No model can grant itself access. Persist execution state and terminal events; cancellation cooperative.
## Catalog and showcase
Lambda Insights: actual graph queries simulated CloudWatch metrics, retrieves authorised published knowledge, produces cited findings and chart artifact. Lambda Scout: separate profile/graph using shared Scout archetype, virtual clock detects anomaly and triggers report. Knowledge Assistant: retrieval, evidence sufficiency, cited answer. Developer Interview/Refinery: adaptive questions, claim/evidence synthesis, review draft. Jira and Confluence generic, specialised and custom template agents share connectors; additional AWS agents reuse tools and archetypes. FinOps cross-resource; Pinger and Security later catalog expansion. Do not implement every catalog entry for first release.
The versioned Lambda Insights simulation, evidence rules and protected report protocol are documented in [M3.10 Lambda Insights Agent](../docs/milestone-3/m3.10-lambda-insights-agent.md).

## Versioned system templates
The workspace catalog resolves an exact system template to its pinned archetype, readable tools and shared skills. The template library validates typed inputs against current connector, knowledge and skill authority. Profile publication resolves those inputs again and records the source pin on the immutable version. Lambda Scout previews a consent-backed trigger configuration. Scheduling, policy activation and investigation handoff remain explicit Scout operations. [Template library and builder handoff](../docs/milestone-5/m5.06-agent-template-library.md)

The guided builder uses those same descriptors and services. An interactive test submits the saved profile version as an admission precondition and opens the existing run inspector. [No-Code Agent Builder](../docs/milestone-5/m5.07-no-code-agent-builder.md)

## Assisted personal skills

A bounded, authenticated authoring session targets an exact interactive profile version. A scripted Model Gateway call proposes requirements and plain-text skill content without callable tools. Explicit review, deterministic composition validation, personal publication and selection precede any test. Execution admission accepts exact personal-skill and simulation-generation preconditions. [M5.8 implementation and evidence](../docs/milestone-5/m5.08-ai-assisted-skill-authoring.md)

## Triggers and artifacts
Scheduled, one-time and webhook trigger contracts; simulated scheduler and explicit webhook test input. Production trigger identity, deduplication and authentication required. Artifacts immutable versions with provenance and ACL; report/chart first, sharing/password/custom domain/slides/analytics later. No executable untrusted HTML. Execution trace is actual graph events, not fabricated history. Model reasoning quality separately evaluated with live models later.
## Acceptance
Saved investigation and monitoring reports use the immutable artifact version as their presentation and export source. Each disclosure requires continuing authority for its captured evidence. The file contracts, chart rules and acceptance journeys are specified in [M5.5 Reports and Charts](../docs/milestone-5/m5.05-reports-and-charts.md).

Same graph compiled in both server modes; scripted model emits real tool calls; conditional branch, failure/retry, approval interrupt/resume and denied write covered by tests; no duplicate side effect after resume; evidence and trace linked to execution.

## AWS connector integration
AWS agents and Scouts reuse organisation-owned connectors via explicit workspace shares. Resolve credentials only inside authorised tool execution; simulated adapters in M3, live STS/SDK in M6. See [AWS connector V1](11-aws-connector-v1.md).

## Workspace connector access modes
Managed (default) uses explicitly shared organisation connectors; Independent uses workspace-owned provider-supported credentials. Both workspace types use the same resolver, policy and provider ports. Resource Groups optional; direct resource bindings supported. M2 adds mode and simulated knowledge connectors; M3 agent bindings and AWS simulation; live adapters M6. See [connector access modes](12-connector-access-modes.md).

## Runtime recovery and isolation
M3 introduces ModelGateway, worker/queue/checkpoint/lease ports and tool invocation ledger with replay-safe recovery; M4 adds approval-bound writes and reconciliation. Credentials resolved only in action plane; unknown non-idempotent effects never blindly retried. See [runtime infrastructure RFC](13-agent-runtime-execution-infrastructure.md).

## Conversational Agent Tasks
See [Agent Tasks and Notifications V1](15-agent-tasks-notifications.md). Eligible agents can create confirmed scheduled, one-time or conditional tasks from chat, using the shared execution runtime and trigger framework. In-app chat and inbox notifications, task lifecycle and management are M5 scope; no M3/M4 expansion.
M3.11 runs the versioned Knowledge Assistant on the shared compiled graph, with scoped M2 retrieval, exact citation checks, facet-level assessment and fenced protected publication. The implementation document records the input, limits, authority and recovery guarantees. [M3.11 Knowledge Assistant](../docs/milestone-3/m3.11-knowledge-assistant.md)

## M5.10 simulation clock and worker lifetime

Demo controls advance the generation-owned operational clock, tick existing triggers and wake the existing pump. Model and provider attempts still pass through their accepted gateways. Replacement fences the old worker before new requests can resolve its services. Provider effects already issued remain attributable to their original generation. [Scenario Lab lifecycle](../docs/milestone-5/m5.10-scenario-lab.md)
