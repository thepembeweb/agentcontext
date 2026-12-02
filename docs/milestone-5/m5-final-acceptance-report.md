# M5 offline acceptance report

## Executive summary

M5.11 adds a guided entry in Scenario Lab, bounded conversational monitoring, a protected private destination for the originating agent interaction, and navigation between delivered messages, tasks, runs, evidence and the notification centre. Knowledge, Agents and Governance use the existing application services. The loadable chapters have explicit generation boundaries. The native checkout journey uses existing deterministic Lambda measurements.

The accepted baseline is `69a02dec7a81544d49be770e5e610e4f30d984fe`. GitHub showed each predecessor below merged. Its implementation handoff records earlier acceptance evidence. The browser suites listed below are current regression entry points. New observations and release-gate results are recorded separately.

## Package acceptance matrix

| Package and predecessor handoff | Merged PR | Journey | Behaviour in accepted evidence | Integration change | Offline limit | Current browser test | Current passes (mock / simulated) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [M5.1](m5.01-trigger-framework.md) | [#33](https://github.com/thepembeweb/agentcontext/pull/33) | D | Scheduled occurrence deduplication and fresh consent | Guidance | Virtual clock and local queue | [triggers](../../apps/web/tests/triggers.spec.ts) | 2 / 2 in the linked suite |
| [M5.2](m5.02-scout-archetype.md) | [#34](https://github.com/thepembeweb/agentcontext/pull/34) | C | Repeated anomalous observations share an episode and notification intent | Guidance | Bounded monitoring windows | [scouts](../../apps/web/tests/scouts.spec.ts) | 2 / 2 in the linked suite |
| [M5.3](m5.03-lambda-scout.md) | [#35](https://github.com/thepembeweb/agentcontext/pull/35) | C | Monitoring, protected investigation handoff and coverage reports | Guidance | Native measurement requires Fastify | [scouts](../../apps/web/tests/scouts.spec.ts) | 2 / 2 in the linked suite |
| [M5.4](m5.04-artifact-framework.md) | [#36](https://github.com/thepembeweb/agentcontext/pull/36) | B, I | Immutable capture, digest, source provenance and denied reads | Cross-feature artifact denial | Source authority must remain current | [artifacts](../../apps/web/tests/artifacts.spec.ts) | 3 / 3 in the linked suite |
| [M5.5](m5.05-reports-and-charts.md) | [#37](https://github.com/thepembeweb/agentcontext/pull/37) | B, C | Structured charts and versioned, audited exports | Guidance | Supported report formats only | [artifacts](../../apps/web/tests/artifacts.spec.ts) | 3 / 3 in the linked suite |
| [M5.6](m5.06-agent-template-library.md) | [#38](https://github.com/thepembeweb/agentcontext/pull/38) | G | Template version and permitted input validation | Guidance | Versioned system templates | [agent-templates](../../apps/web/tests/agent-templates.spec.ts) | 4 / 4 in the linked suite |
| [M5.7](m5.07-no-code-agent-builder.md) | [#39](https://github.com/thepembeweb/agentcontext/pull/39) | G, J | One published scoped profile and eligible test execution | Guidance | Supported template graphs | [agent-builder](../../apps/web/tests/agent-builder.spec.ts) | 11 / 11 in the linked suite |
| [M5.8](m5.08-ai-assisted-skill-authoring.md) | [#40](https://github.com/thepembeweb/agentcontext/pull/40) | G, I | Private published skill, selected version and execution pin | Guidance | Scripted authoring | [skill-authoring](../../apps/web/tests/skill-authoring.spec.ts) | 6 / 6 in the linked suite |
| [M5.9](m5.09-connector-management-extensions.md) | [#41](https://github.com/thepembeweb/agentcontext/pull/41) | D, G, H | Filtered groups, exact mode migration and explicit resumption | Consent prerequisites | Synthetic connector credentials | [connector-management](../../apps/web/tests/connector-management.spec.ts) | 5 / 5 in the linked suite |
| [M5.10](m5.10-scenario-lab.md) | [#42](https://github.com/thepembeweb/agentcontext/pull/42) | A–K | Versioned scenario replacement, provider faults and time control | Integrated guide in existing Lab | Owner-only controls, in-process generation | [scenario-lab](../../apps/web/tests/scenario-lab.spec.ts) | 2 / 3 in the linked suite |
| [M5.12](m5.12-agent-tasks-lifecycle.md) | [#43](https://github.com/thepembeweb/agentcontext/pull/43) | D, E, J | Task, immutable V1, backing trigger, run attribution and fencing | Task card management link | In-memory scheduling | [agent-tasks](../../apps/web/tests/agent-tasks.spec.ts) | 1 / 1 in the linked suite |
| [M5.13](m5.13-conversational-task-creation.md) | [#44](https://github.com/thepembeweb/agentcontext/pull/44) | D, E | Scripted proposal, exact review, explicit activation and recovered receipt | Conditional input and shared editor | Bounded grammar | [conversational-tasks](../../apps/web/tests/conversational-tasks.spec.ts) | 7 / 7 in the linked suite |
| [M5.14](m5.14-conditional-monitoring-delivery.md) | [#45](https://github.com/thepembeweb/agentcontext/pull/45) | D, F, J | Silent no-match, matched intent, deferred delivery and stable identity | Private origin and current profile proof | In-app channels only | [task-monitoring](../../apps/web/tests/task-monitoring.spec.ts) | 1 / 1 in the linked suite |
| [M5.15](m5.15-task-management-notification-centre.md) | [#46](https://github.com/thepembeweb/agentcontext/pull/46) | E, F, I | Versioned task management, per-user notifications, filters and read state | Shared chat renderer and return to My Agents | Private workspace scope | [task-management](../../apps/web/tests/task-management.spec.ts) | 4 / 4 in the linked suite |
| [M5.11](m5.11-integrated-showcase.md) | Independent review pending | A–K | Integrated guide, private message at the original chat, protected return links and focus | New | Generation-local association | [Flagship and quiet hours](../../apps/web/tests/conversational-tasks.spec.ts) | 2 / 2 flagship and quiet-hours cases |

## Integrated readiness and evidence

| Journey | What the operator can verify | Evidence |
| --- | --- | --- |
| A · Knowledge | Reviewed Markdown becomes an indexed publication. A newly scoped assistant cites the exact revision and chunk. The citation opens that revision in Collections with fresh source authority. Source withdrawal removes eligible evidence. | [Publication through citation](../../apps/web/tests/m3-integration.spec.ts) · [Retrieval enforcement](../../packages/application/src/retrieval.test.ts) · [Protected evidence](../../apps/api/src/knowledge-evidence.test.ts) |
| B · Investigation | Pinned Lambda Insights executes with governed metric and config tools. The result, trace, model accounting and artifact reader reference the source execution. | [Native investigation](../../apps/api/src/lambda-insights.test.ts) · [Reports and artifacts](../../apps/web/tests/artifacts.spec.ts) |
| C · Scout | A scheduled observation opens an episode. Repeated anomalous windows do not multiply its domain notification. Authorised Insights handoff and report coverage stay scoped. | [Native monitoring](../../apps/api/src/lambda-scout.test.ts) · [Browser handoff](../../apps/web/tests/scouts.spec.ts) |
| D · Chat watch | At 12:45 UTC propose p95 above 500 ms. At 13:00 the run settles no-match. At 13:15 the same immutable version matches. The chat, inbox and TaskRun reference one logical notification. | [Browser watch](../../apps/web/tests/conversational-tasks.spec.ts) · [Repository and audit counts](../../apps/api/src/task-monitoring.test.ts) |
| E · Task replacement | A chat card links to the same management detail. Pausing, exact review, immutable replacement, explicit resume and subsequent run retain task identity. | [Chat editing and recovery](../../apps/web/tests/conversational-tasks.spec.ts) · [Management replacement](../../apps/web/tests/task-management.spec.ts) |
| F · Delivery | Stop-after-match can complete at intent commit during quiet hours. The chat stays empty until delivery commits. Further clock advances produce no new run for that completed task. | [Quiet-hours browser journey](../../apps/web/tests/conversational-tasks.spec.ts) · [Notification lifecycle](../../apps/api/src/task-monitoring.test.ts) |
| G · Customisation | Builder validates permitted scope and publishes a version before test execution. A private skill applies only to its selected user and pin. | [Builder](../../apps/web/tests/agent-builder.spec.ts) · [Private selection across sign-in](../../apps/web/tests/skill-authoring.spec.ts) · [Skill isolation](../../apps/api/src/skill-authoring.test.ts) |
| H · Governance | Independent Maya approves or denies Daniel’s synthetic Jira proposal. A native approved path issues one effect. Denial prevents dispatch. | [Browser approval](../../apps/web/tests/jira-write.spec.ts) · [Provider ledger](../../apps/api/src/jira-write.test.ts) |
| I · Restricted user | Protected reads independently apply workspace, resource, principal and evidence grants. The new journey reuses Daniel's actual task, private delivery, execution and artifact under Taylor's authenticated session. | [Cross-principal browser reads](../../apps/web/tests/conversational-tasks.spec.ts) · [Transport isolation](../../apps/api/src/server.test.ts) · [Trace isolation](../../apps/web/tests/observability-access.spec.ts) |
| J · Recovery | Lost confirmation and delivery acknowledgements keep their original identities. Consent withdrawal fences deferred delivery even after restoration. Reset retires old proposals, pending operations and association lookups. | [Task confirmation](../../apps/api/src/agent-tasks.test.ts) · [Outbox, reset and association](../../apps/api/src/task-monitoring.test.ts) · [Generation tests](../../packages/demo-runtime/src/scenario-lab.test.ts) |
| K · Evaluation | Versioned retrieval evaluations record returned references. Native agent evaluations retain their dataset, pinned profile, trajectory, assertions and judge attribution. | [Retrieval evaluation](../../packages/application/src/evaluation.test.ts) · [Native agent evaluation](../../apps/web/tests/agent-evals.spec.ts) |

### Faults and authorisation

The existing model and metric fault adapters, degraded retrieval fixture, tool denial, human refusal, uncertain Jira write outcome and held operations across generation replacement remain the sources of failure evidence. Actual delivery and read audits are counted on the new flagship path. Both shared HTTP transports exercise binding, re-selection, another owner, denied investigator, deleted destination and stale generation. Sender identity and URL parameters alone cannot authorise a read. [Scenario controls](../../packages/demo-runtime/src/scenario-lab.test.ts) · [Safe write](../../apps/api/src/jira-write.test.ts) · [Approval](../../apps/api/src/approval-resumption.test.ts) · [Connectors and resource groups](../../apps/web/tests/connector-management.spec.ts)

### Screens captured from product sessions

| Chapter | Screen evidence |
| --- | --- |
| Entry and Scenario Lab | [Integrated guide](../screenshots/m5.11-showcase.png) · [Accepted Scenario Lab](../screenshots/m5.10-library-simulated.png) |
| Knowledge | [Workspace](../screenshots/m2-knowledge-freshness.png) · [Resolved citation](../screenshots/m5.11-citation.png) · [Opened immutable revision](../screenshots/m5.11-source-revision.png) |
| Investigation and Scout | [Lambda Insights](../screenshots/m3.13-simulated-lambda.png) · [Scout anomaly](../screenshots/m5.10-scout-observation.png) · [Execution evidence](../screenshots/m5.10-execution-evidence.png) |
| Watch and chat | [Conditional proposal](../screenshots/m5.11-conditional-proposal.png) · [Authoritative review](../screenshots/m5.11-review.png) · [Committed card](../screenshots/m5.11-committed-card.png) · [Attributed delivery](../screenshots/m5.11-originating-message.png) |
| Management and inbox | [Tasks](../screenshots/m5.15-task-management.png) · [Notification centre](../screenshots/m5.15-notification-centre.png) |
| Artifact, builder and skill | [Saved report](../screenshots/m5.05-investigation.png) · [Validated builder](../screenshots/m5.07-validated.png) · [Private skill draft](../screenshots/m5.08-draft.png) · [Private skill selection](../screenshots/m5.08-selection.png) |
| Governance and restricted access | [Approval preview](../screenshots/m4.04-jira-review.png) · [Restricted deep link](../screenshots/m5.11-restricted.png) |

Screens bearing M5.11 filenames come from the simulated browser journey. Earlier milestone filenames identify the accepted captures of unchanged surfaces.

## Runtime and product limits

Browser mock uses an in-page runtime and labelled replay. The simulated server runs the actual graph, gateway, journal, condition evaluator and delivery service against scripted providers. Native Scout observations, Jira writes and execution-based agent evaluations require Fastify. Each mode loses its operational state when its runtime is retired. Static live-compatible builds exclude Scenario Lab and its worker asset. Neither offline runtime provides background work after shutdown.

The conditional grammar covers checkout duration and error rate. Compound predicates use the structured editor. External delivery, unrestricted natural language, live provider quality, durable conversation threads, distributed leases, production queues and persistent evidence retention belong to later work. Questions about new provider integrations or business predicates require a supported tool and authority model. [M6 durability register](m5-to-m6-handoff.md)

## Quality evidence and release recommendation

On the focused simulated browser run the checkout watch produced zero tasks before confirmation, one task, one immutable V1 linked to its backing trigger, two eligible occurrences and two distinct executions. The first settled no-match with zero ordinary intents. The second settled match with one inbox identity, one delivered reference, one delivery attempt and one committed chat article. Reopening the chat after reload retained one message. Repeating mark-read left unread at zero, with one delivery-success audit and one read audit. The native task repository regression independently checks one backing trigger because task-owned triggers are intentionally filtered from the standalone Triggers list.

The quiet-hours journey observed a completed task with one run, one deferred intent, zero attempts and zero visible messages during the quiet period. At its boundary, one message appeared. Another advance left the run and message counts at one. The two new browser journeys also exercise keyboard opening of the guide, focus on the proposal and follow-up composer, labelled fields, textual verdicts, empty-chat status, notification navigation, and chat width at a 390-pixel viewport. These checks cover the tested interactions. Full accessibility certification is outside the evidence.

The pinned toolchain was Node 22.19.0 with pnpm 10.26.0. These commands ran on the M5.11 implementation.

| Gate | Observed result |
| --- | --- |
| Frozen installation | Passed with the committed lockfile |
| Lint and strict typecheck | Passed |
| Full workspace tests | 2,070 passed across eight packages |
| Contract tests | 80 schema and 1,343 API tests passed. These also run in the workspace suite. |
| Architecture boundaries and OpenAPI | Both passed |
| Build | All 12 build tasks passed, including the live-compatible web build |
| Full browser mock | 104 passed, 51 mode-specific skips |
| Full simulated Fastify | 154 passed, 1 mock-startup-only skip |
| Focused browser acceptance | The checkout watch and quiet-hours delivery passed in both mock and simulated modes |
| Focused protected association | Both transport cases passed, covering creation, lookup, deletion, reset and principal isolation |

The first local mock suite exposed an active source link in a standalone renderer fixture. The inspector now constructs the link after resolving the protected citation. The existing inert-content assertion remains in place. The first sandboxed API streaming check required local loopback access. Its unchanged full suite passed with that access.

**Release recommendation.** The local results support independent M5 acceptance review. The pull request records the exact submitted commit and the hosted Ubuntu gate outcome. Independent milestone acceptance is outstanding. [Implementation PR and exact-head checks](https://github.com/thepembeweb/agentcontext/pull/47/checks)
