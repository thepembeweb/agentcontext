# RFC — Agent runtime and execution infrastructure

Status: approved direction for M3 onward; not an implementation claim. Based on the four-workload deployment model (reasoning, agent loop, action, state), extended for AgentContext governance. Three product pillars remain Knowledge, Agents and Governance. No expansion of active M2 scope.

## Architecture
Four logical execution planes: Reasoning (model inference), Orchestration (LangGraph CPU runtime), Action (authorised tools), State (externalised execution persistence). Governance is a cross-cutting control plane, not a mandatory fifth service. M3–M5 modular monolith with explicit ports and simulated adapters; physically separate trust boundaries in live mode. Do not introduce Kubernetes or microservices solely to match the model.

## Reasoning
ModelGateway port handles structured requests/results, model/profile version, usage, latency, timeouts, cancellation, rate limits, bounded retry and token/cost budgets. Scripted model in simulation; OpenAI adapter in M6. No GPU infrastructure in V1. Model sees only authorised/redacted context and tool results, never connector credentials. Provider-independent interfaces; no unsupported quality claims.

## Orchestration
Actual LangGraph JS graph with versioned profiles, skills, tools and graph definitions pinned per execution. Stateless worker abstraction receives execution ID, obtains exclusive lease with monotonically increasing fencing token, loads checkpoint and resumes compatible graph. Persist execution state outside worker process in live mode. Queue delivery at least once; duplicate deliveries must not create duplicate logical executions. Execution states queued/running/waiting-human/waiting-tool/succeeded/failed/cancelled with explicit legal transitions. Pause releases worker capacity; resume reauthenticates/re-authorises current principal, policy and resource scope. Bound steps, time, retries, token and tool budgets; cooperative cancellation and stale-worker fencing. Never hold a database transaction or global lock across inference or external calls.

## Action
ToolGateway is mandatory for all external actions and knowledge access. Validate typed arguments, trusted execution identity, current workspace membership, connector mode, organisation restriction, share/ownership, delegation, resource scope, capability, tool policy, approval and budget. Resolve credentials only inside authorised action execution; no model-provided credential/ARN/URL override. Managed and Independent connectors share the resolver. Separate live workload identities for orchestration and action; orchestration cannot read connector secrets. Short-lived scoped STS/installation tokens where available; personal credentials server-side, explicit delegation and expiry/revocation checks. Default-deny egress with provider-specific allowlists where feasible; protect against SSRF and prompt injection; redact outputs and traces. Recheck before returning protected results. Revocation cannot undo an already committed external effect.

Isolation tiers: trusted internal services; restricted workers for predefined external API reads/writes (writes require configured approval); resource-limited parsing; ephemeral strongly isolated sandbox for untrusted code/shell/browser automation. No container per ordinary API call. Untrusted execution deferred; no claim that in-process simulated adapters provide physical isolation.

## State and recovery
Ports: ExecutionRepository, ExecutionQueue, CheckpointRepository (LangGraph-compatible), ExecutionLeaseRepository, ToolInvocationRepository, ModelGateway, ToolGateway, ArtifactStore, Clock and IdGenerator. Persist execution, conversation, graph checkpoint, invocation ledger, approval, evidence references, trace, artifact metadata and evaluation records with workspace scope, retention and redaction. Distinguish durable operational state from telemetry. M3 in-memory adapters demonstrate recovery across worker replacement within runtime; restart durability only M6. Browser mock supports shared lifecycle or explicitly labelled replay; never fake actual graph execution.

Checkpoint before dispatching tool intent and after recording result. Stable invocation ID/idempotency key derived from logical execution/node occurrence, not retry attempt. Ledger fields: invocationId, executionId, nodeOccurrence, tool/version, argumentsHash, idempotencyKey, actor/workspace, connector/resource scope, status pending/running/succeeded/failed/outcome-unknown, attempt, lease fence, resultReference, externalOperationId, timestamps. Persist intent before side effect; commit outcome before advancing graph. Atomically coordinate checkpoint and ledger where possible, otherwise use recoverable state machine/outbox. Replayed completed invocation reuses authorised recorded result, never blindly re-executes. Classify tools read-only, provider-idempotent, reconcilable, non-idempotent. Retry reads within budgets; use stable provider idempotency key for supported writes; reconcile ambiguous writes using external correlation or require human review. A crash after external success before local commit is outcome-unknown; checkpointing alone does not guarantee exactly-once external effects. Do not retry unknown non-idempotent writes automatically. Approval binds exact args hash and invocation, single-use logical operation; reauthorise on resume and reconcile replay.

Lease acquisition/renewal/expiry and fenced commits prevent stale workers from advancing state. Fencing cannot stop already-issued external calls; use provider idempotency/reconciliation. Queue publication and durable state transitions use transactional outbox or equivalent recovery; acknowledge delivery only after safe durable transition. Dead-letter and bounded retry policy; expose failure reason and recovery action. Reset invalidates generation, jobs, checkpoints and credentials in simulation.

## Live deployment proposal
OpenAI hosted inference; Fastify API; ECS Fargate CPU orchestration workers; restricted Lambda for bounded short tools or Fargate for longer tools; MongoDB Atlas for durable state/checkpoints/ledger; SQS for queue; EventBridge Scheduler for triggers; S3 for large artifacts; configurable encrypted MongoDB vault (default) or AWS Secrets Manager for connector credentials; STS for AWS resource access; CloudWatch/OpenTelemetry for observability. Redis optional only if justified. Final service sizing, queue topology, MongoDB checkpointer compatibility and isolation design validated M6–M7. API/worker independently deployable; no EKS requirement.

Scaling: reasoning provider concurrency/tokens/rate limits/cost; orchestration active executions, queue age/depth and latency; action per-tool queue age/concurrency/upstream quotas; state throughput, latency, connections and storage. Backpressure, per-org/workspace quotas and fair scheduling; avoid retry storms. Correlate execution, checkpoint, invocation, model call, approval and audit IDs; monitor stuck jobs, lease loss, unknown outcomes, recovery latency and cost. Governance enforces model budgets, tool policies, approval, retention and evaluation across planes.

## Delivery
M3: logical plane boundaries, model gateway, worker/queue/checkpoint/lease/ledger ports and simulated implementations; actual LangGraph Lambda Insights; recovery, duplicate delivery and read-only tool tests.
M4: approval interrupt/resume, simulated write tool idempotency/reconciliation, policy and credential isolation contracts, audit and evaluation.
M5: Scout/scheduled execution reuse, integrated showcase.
M6: real MongoDB persistence/checkpointer, SQS/outbox, OpenAI, AWS/provider adapters, restricted action identity and deployment integration tests.
M7: controlled pilot infrastructure, actual physical isolation validation, mandatory security, bounded fixed capacity, essential logging/health, rollback and backup/recovery, and core functionality acceptance. M8: full autoscaling, observability, disaster recovery, advanced security, failure injection and production acceptance. See the sequencing and per-capability live gates in spec 14; no external action before applicable isolation and approval.
Backlog: untrusted programmatic tool execution sandbox, self-hosted inference, advanced distributed scaling. M2 refinery application-managed checkpoint remains unchanged.

## Acceptance

In Scenario Lab, the first successful worker claim starts one elapsed execution budget. Replacement workers inherit its deadline. Tool attempts share a cutoff measured from the first ledger admission. Lease renewal and expiry use the same elapsed domain as the watchdog. A scenario advance can expire business authority during a provider call. Issue, publication and recovery each recheck the fence and current authority, and retain the receipt for an already issued effect. [Clock domains and execution evidence](../docs/milestone-5/m5.10-scenario-lab.md#clock-domain-matrix)

- Actual graph uses scripted model and authorised mock tools; no external credentials in CI.
- Worker replacement resumes from checkpoint without repeating completed logical invocation.
- Duplicate queue delivery and stale lease/fence cannot advance execution twice.
- Crash before dispatch, during call, after external success before outcome commit, and after outcome before checkpoint covered; unknown non-idempotent effect not blindly retried.
- Revoked membership/share/credential or changed approval arguments blocks resumed tool use.
- Model and orchestration cannot access connector secrets in live deployment; simulated boundary tested without claiming physical isolation.
- Cancellation, timeout, budget exhaustion, queue retry/dead-letter and reset fencing tested.
- Trace and ledger correlate without exposing secrets; live restart recovery and independent scaling verified before production release.

## Secret-provider acceptance amendment (2026-12-04)
M6.11A shared foundation acceptance is distinct from selected-provider compatibility and physical deployment isolation. M6.11A.1 introduces the default encrypted MongoDB vault, with externally protected master keys; AWS Secrets Manager remains optional. No live external action is permitted before the selected provider's real compatibility and physical workload isolation gate is satisfied. Orchestration must lack both secret-value access and decryption capability. See spec 14 and the forthcoming M6.11A.1 specification. Dedicated distributed acceptance infrastructure is not mandatory; local role tests alone do not prove deployed isolation.
