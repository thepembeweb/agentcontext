# ENG-001 validation inventory

Baseline 37d81e55057e1b41fe5d8f19885c2a724862e05d. Package test globs are relative to the referenced package. Legacy CI keeps the original commands through rollout.

| Original command | Selection and dependencies | Environment or security scope | Optimized job and frequency |
| --- | --- | --- | --- |
| pnpm install --frozen-lockfile | All lockfile importers | Node 22.19.0 and pnpm 10.26.0 | Every selected job |
| pnpm exec turbo run lint, pnpm exec eslint . --max-warnings=0 | Manifest lint scripts and root ESLint | Offline static validation | offline, affected Turbo packages and shared ESLint on every run |
| pnpm typecheck, pnpm build | Manifest scripts, dependency builds, TypeScript and web Vite outputs | Offline static validation | offline, affected typecheck and Tier 3 build |
| pnpm test | Turbo invokes every selected manifest's test script. Most use Vitest defaults. Worker selects src, Mongo selects four .test.ts files, web uses Node on task-intent and task-review | Offline workspace | offline, affected packages in development and all in Tier 3 |
| pnpm test:contract | Contracts and API manifest test scripts, both use argument-free vitest run | Same runner and inputs as the workspace test | offline through pnpm test, Tier 3 and affected consumers |
| pnpm test:aws:verify | Worker test/aws-verification.test.ts and test/aws-verification-sdk.test.ts | Offline AWS verification and SDK fixtures | offline, Tier 3 and credential impact |
| pnpm test:aws:credentials | Worker test/aws-credentials.test.ts | Offline AWS STS and authority | offline, Tier 3 and credential impact |
| pnpm test:aws:verify:live plan | Worker src/aws-verification-acceptance.ts | Offline AWS acceptance plan | offline, Tier 3 |
| pnpm check:boundaries | Boundary checker and its Node tests | Offline import and security boundary checks | offline, every run |
| pnpm check:openapi | Public contract and persisted OpenAPI consistency | Offline static API contract | offline, Tier 3 and shared contracts impact |
| pnpm test:integration:tasks:live plan | AWS runtime adapter scripts/live.ts | Offline tasks and deployment plan | offline, Tier 3 |
| pnpm test:e2e:mock, pnpm test:e2e:simulated | Chromium tests/**/*.spec.ts in both Playwright projects | Mock Vite or simulated Fastify and Vite, isolated runners | browser, two shards per selected mode, all four in Tier 3 |
| pnpm mongo apply/status/verify-indexes/validate | Canonical migration operator and scratch database | Local Mongo replica and standalone | persistence, selected and Tier 3 |
| pnpm test:conformance | Mongo adapter test/{offline,execution-memory,secret-envelope,task-memory}.test.ts | Mongo job environment, memory conformance | persistence, selected and Tier 3 |
| pnpm test:mongodb | Mongo adapter test/*.integration.ts, including task-runtime, task-artifact, upgrades and execution | Local Mongo replica with serial failpoints | persistence, selected and Tier 3 |
| pnpm test:iam:mongodb | API test/*.iam.integration.ts, including AWS durable setup | Local Mongo replica, authorization and restart | persistence, selected and Tier 3 |
| pnpm test:execution:mongodb | Adapter test/execution.integration.ts and test/execution-tools.integration.ts, API test/*.execution.integration.ts | Local Mongo replica and API durable approval/execution | persistence, selected and Tier 3 |
| pnpm test:knowledge:mongodb | API test/*.knowledge.integration.ts | Local Mongo replica | knowledge, selected and Tier 3 |
| pnpm test:retrieval:conformance | Domain production-retrieval, application production-ranking, API retrieval-providers and voyage-diagnostic | Offline cases in Mongo job environment | knowledge, selected and Tier 3 |
| pnpm test:retrieval:mongodb | API test/*.retrieval.integration.ts | Mongo and Atlas Local stack | knowledge, selected and Tier 3 |
| pnpm check:queue:infra, pnpm test:queue:integration | Queue/IAM infrastructure checker and API test/*.queue.integration.ts | Mongo replica and SQS emulator | queue, selected and Tier 3 |
| pnpm test:secrets:conformance | Credential management and AWS Secrets Manager adapter manifest tests | Offline conformance in credential job environment | credentials, selected and Tier 3 |
| pnpm test:integration:secrets:live plan | Secrets adapter scripts/live.ts | Offline secrets and deployment plan | credentials, selected and Tier 3 |
| pnpm test:secrets:mongodb | Worker test/{credential,authority,issue,races,managed}.integration.ts | Dedicated initial credential stack, Mongo persistence | credentials, selected and Tier 3 |
| pnpm test:secrets:integration | Worker test/*.integration.ts, including archive, restore, task and GitHub upgrades | Local Mongo and AWS Secrets Manager emulator, default fixture provider | credentials, selected and Tier 3 |
| pnpm test:secrets:provider | Worker test/*.integration.ts through run-mongo-provider.mjs | Local Mongo vault with fixture key and provider override | credentials, selected and Tier 3 |
| pnpm test:github:onboarding | Worker test/{github-onboarding,github-upgrade}.integration.ts | Both secret providers in dedicated onboarding phase | credentials, selected and Tier 3 |
| pnpm test:atlassian:onboarding | Worker test/atlassian-onboarding.integration.ts | Dedicated fresh credential fixture phase for both providers with injected Atlassian sender | credentials, selected and Tier 3 |
| pnpm test:github:credentials | Worker test/github-credentials.integration.ts and its isolated issue/revoke child processes | Both secret providers in the recreated GitHub workload phase | credentials, selected and Tier 3 |
| pnpm test:github:reads | Worker src/github/reads.test.ts | Deterministic GitHub transport. Included in workspace tests | offline and Tier 3 |
| pnpm test:github:reads:providers | Governed read, snapshot publication integrity and historical disclosure cases in worker test/github-credentials.integration.ts | Both secret providers in a recreated GitHub read phase | credentials, selected and Tier 3 |
| pnpm test:aws:tools | Worker test/aws-tools.test.ts | Deterministic Lambda and CloudWatch SDK fixtures | legacy offline and optimized credentials |
| pnpm test:aws:tools:providers | Governed AWS SDK publication, settlement, recovery and disclosure cases in worker test/aws-credentials.integration.ts | Both secret providers in a recreated AWS SDK phase | credentials, selected and Tier 3 |
| pnpm test:aws:setup:providers | Worker test/aws-setup.integration.ts | Both providers in dedicated onboarding/setup phase | credentials, selected and Tier 3 |
| pnpm test:aws:verify:providers | Worker test/aws-verification.integration.ts | Both providers in recreated verification phase | credentials, selected and Tier 3 |
| pnpm test:aws:credentials:providers | Worker test/aws-credentials.integration.ts | Both providers in recreated STS phase | credentials, selected and Tier 3 |
| pnpm test:secrets:isolation | Mongo adapter test/secret-isolation.ts | Existing Docker workload isolation probes | credentials, selected and Tier 3 |

## Repeated execution

- The optimized offline job drops the redundant contract wrapper. Both manifest scripts execute the same Vitest suites on the same offline runner. The local root command and legacy invocation remain available.
- The standalone AWS verification and STS units remain. The workspace worker command selects src, while the focused commands select test.
- Credential tests repeat for the two material custody providers and their dedicated fixture lifecycles. Focused Mongo lifecycle, onboarding, setup, verification, STS, archive/restore and isolation retain their existing environments.
- The adapter execution tests repeat across foundation and focused execution. The focused legacy gate pairs them with API execution and remains. The memory, retrieval and secrets conformance repetitions also remain because their CI job environments differ.
- The R01 accepted baseline 49465c5d02c1c12909211d2dc375719f7adf7bf9 adds test:github:credentials. The optimized job keeps its standalone provider matrix and accepted fixture recreation alongside GitHub onboarding, AWS setup and AWS verification.
- The task-specific Mongo command selects task-runtime.integration.ts and task-artifact.integration.ts from the same configuration as the required full Mongo command. Task memory, task monitoring and AWS runtime conformance also participate in workspace tests.
- Hosted Windows compatibility remains manually dispatchable for build, owner bootstrap, ingestion and boundaries. Separately authorized live provider operations remain outside these CI jobs.

## R01 impact ownership

Domain, contracts, ports, application, transport, agent framework, mock and MongoDB adapters, demo runtime, mock handlers, credential management and the Secrets Manager adapter are shared policy or runtime packages. Direct changes to any of them select full validation. These packages carry or consume shared data and authority across connector, IAM, approval, execution, task and disclosure paths. In the pinned graph, domain feeds contracts, MongoDB, the credential worker and the API. The full selection also applies if those edges change.

| Integration owner | Minimum suite(s) selected for a changed or transitively affected owner |
| --- | --- |
| API, web, browser API client | Browser |
| Credential worker, MongoDB adapter | Persistence and credentials |
| OpenAI adapter | Knowledge |
| SQS adapter | Persistence and queue |
| AWS runtime adapter | Persistence, queue and credentials |

API source narrows only at registered Knowledge entrypoints. Accepted API integration file patterns select their corresponding suites. Unclassified API source and direct MongoDB adapter changes use full validation. Scoped AWS and GitHub worker edits retain provider and persistence gates and include browser validation through the API consumer. The simulated Knowledge strategy retains knowledge and browser. Durable Knowledge also retains persistence and credentials because it checks grants, membership and connector authority. Web-only edits retain browser validation.

## R01 validation policy inputs

| Input | Discovery and review rule |
| --- | --- |
| Orchestration and aggregation | All tracked files under `.github/workflows/`, `.github/actions/`, `scripts/`, and package-level `scripts/`, `ci/` and `validation/`. Includes shard matrix, boundary and OpenAPI launchers and the required job registry. |
| Commands and toolchain | Complete `package.json` files, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `turbo.json`, TypeScript configuration, Node pin files, package manager config and hooks, and Git checkout and ignore configuration. Both script changes and unrelated manifest metadata changes require comparison. |
| Discovery and test environment | Vitest, Playwright, Vite, ESLint and other recognized test configuration names, executable `*.config.*` files, setup and teardown entrypoints, test server and port helpers, and tracked environment configuration. |
| Integration fixtures and providers | Compose and Dockerfiles, `infra/`, package infrastructure, and non-case support under package `test/`, `tests/`, `e2e/` and `__tests__/`. Includes the Mongo provider launcher, provider fixture defaults, browser startup, Mongo test fixtures and workload isolation launcher. |
| Production-tree validation entrypoints | The AWS verification acceptance plan and Mongo migration operator are named because the CI commands invoke them from `src/`. Register any additional validation entrypoint that lives outside the discovered families. |
| Ordinary source, test cases and docs | File identities outside these families remain part of the exact candidate SHA. Normal `*.test.*`, `*.spec.*` and `*.integration.*` case bodies still receive ordinary independent code review. |

The policy digest includes the literal Git path, regular-file mode and blob identity. It changes for recognized additions, deletions or renames, including a rename with identical contents. Required workflow, setup, manifest, orchestration and dependency metadata provide minimum anchors. Invalidation of a required configuration either blocks trusted dispatch on the digest or causes the affected required suite to fail during comparison. Independent reviewers evaluate assertion changes in individual test implementations.
