# Implementation roadmap
Each milestone is a PR or small PR series with contract changes, tests, screenshots/demo instructions, limitations and acceptance evidence. Do not start next milestone until reviewed.
| Milestone | Deliverables | Exit gate |
|---|---|---|
| 0 Foundation | workspace, contracts, client, MSW, Fastify, DI, CI | same stateful endpoint works both modes; no credentials |
| 1 Shell + IAM | three pillar navigation, workspace/member UI, local sessions, policies | owner/editor/viewer tests and cross-workspace denial |
| 2 Knowledge | collections, notes, source sync, refinery, publication, retrieval | publish and retrieve cited revision |
| 3 Agents | LangGraph, Lambda Insights, knowledge agent, tools, traces | actual graph uses mock tools and knowledge |
| 4 Governance | approval, audit, evaluation dashboards | interrupt/resume and denial tested |
| 5 Showcase | Scout, templates, artifacts, scenario lab, polish | flagship workflow offline, all three pillars |
| 6 Real adapters | MongoDB, search, OpenAI, AWS, connectors, durable state | same contracts and integration tests |
| 7 Production | CDK, monitoring, backups, security, operational runbooks | release readiness review |
## Flagship demo
Import checkout Confluence page; refine missing context via interview; approve and publish; advance clock to detect Lambda p95 anomaly; investigate via actual LangGraph; retrieve published evidence; request approval for simulated Jira write; approve or deny; generate report and inspect trace/evaluation. Repeat as restricted user. All data synthetic. Milestone 5 is first major release, not production certification.
## Backlog
Additional AWS agents and Scouts, FinOps, Jira/Confluence templates, advanced artifact sharing, GraphRAG extraction, programmatic tool execution sandbox, advanced evals and live model quality. Keep behaviors deferred. Prioritise vertical slices over catalog breadth.

Restoration of standard ENG-001 CI at the start of M7.8 is required under [ENG-002](../docs/engineering/eng-002-temporary-accelerated-pilot-delivery.md). M7.8 cannot pass while accelerated mode is active or integrated validation obligations remain open.

## AWS connector V1 delivery
M3 simulated shared connector and Lambda tools; M4 policy/audit; M5 Scout reuse; M6 live CloudFormation/STS/SDK and durable configuration; M7 security and operational validation. M2 includes workspace connector mode and simulated shared/local knowledge connectors. See [AWS connector V1](11-aws-connector-v1.md).

## Workspace connector access modes
Managed (default) uses explicitly shared organisation connectors; Independent uses workspace-owned provider-supported credentials. Both workspace types use the same resolver, policy and provider ports. Resource Groups optional; direct resource bindings supported. M2 adds mode and simulated knowledge connectors; M3 agent bindings and AWS simulation; live adapters M6. See [connector access modes](12-connector-access-modes.md).

## Runtime infrastructure delivery
M3 simulated execution planes, queue/checkpoints/leases/ledger; M4 approval and write recovery; M5 scheduled reuse; M6 durable adapters and restricted action workers; M7 scaling, failure injection and operational validation. M2 scope unchanged. See [runtime infrastructure RFC](13-agent-runtime-execution-infrastructure.md).

## Focused implementation packages
M3–M7 are delivered through the 55 focused assignments in [package roadmap](14-implementation-package-roadmap.md). Package acceptance precedes dependent work; milestone exit gates remain mandatory. M2 unchanged.

## Agent Tasks extension
M5 includes M5.12–M5.15 for task lifecycle, chat creation, conditional delivery and task/inbox management. M5.11 showcase acceptance follows these packages. M6.11 adds durable task and notification storage and scheduling. See specs 14 and 15; total focused packages: 59.
