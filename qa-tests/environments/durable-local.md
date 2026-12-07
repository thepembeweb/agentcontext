# Durable local

QA-001B prepares Mock and Simulated only. Use the [QA seed operator guide](../seed-operator-guide.md) for those runtimes. The separate durable integration compositions below retain their own setup procedures.

The accepted MongoDB adapters cover IAM, Knowledge and publications, connector/governance data, execution and recovery, task/trigger/delivery state and artifacts. [Repository coverage](../../docs/milestone-6/m6.01-repository-coverage.md) and the [adapter integration suite](../../packages/adapters-mongodb/test/mongodb.integration.ts) describe the actual persistence checks. A shared browser journey still starts with `pnpm dev:mock` or `pnpm dev:simulated`, whose composition does not switch to MongoDB when seeded.

Use the [local MongoDB runbook](../../docs/milestone-6/m6.01-local-mongodb.md) for disposable Docker Compose v2 and the local replica set on port 27161. It gives the exact loopback configuration, isolated operator database, migration/validation calls and teardown. Run only the applicable existing command after its infrastructure is ready:

| Scope | Entry point | Evidence and limits |
|---|---|---|
| Repository and IAM | `pnpm mongo status`, `pnpm mongo apply`, `pnpm mongo verify-indexes`, `pnpm mongo validate`, `pnpm test:mongodb`, `pnpm test:iam:mongodb` | Local persistence, transaction and application authority. The IAM operator path is documented separately. [IAM](../../docs/milestone-6/m6.02-durable-iam.md) |
| Knowledge and retrieval | `pnpm test:knowledge:mongodb`, `pnpm test:retrieval:mongodb` | Local durable transitions, revocation, indexed retrieval and failure coverage. The retrieval suite uses its own Compose prereqs. [Knowledge](../../docs/milestone-6/m6.03-durable-knowledge-workspace.md) · [Retrieval](../../docs/milestone-6/m6.07-production-retrieval.md) |
| Execution and queue | `pnpm test:execution:mongodb`, `pnpm test:queue:integration` | Restart, leases, fences and governed execution. Queue suite adds its documented local queue fixture. [Execution](../../docs/milestone-6/m6.04-durable-execution-state.md) · [Queue](../../docs/milestone-6/m6.05-sqs-execution-workers.md) |
| Tasks and artifacts | `pnpm test:tasks:mongodb` | Dedicated task/trigger/delivery/artifact integration. The `pnpm task-runtime` operator composition has separate dependencies, flags and authority. [Task foundation](../../docs/milestone-6/m6.11b-triggers-durable-tasks-artifacts.md) |
| Credential custody | `pnpm test:secrets:mongodb`, `pnpm test:secrets:integration`, `pnpm test:secrets:provider`, `pnpm test:secrets:isolation` | Disposable credential/custody fixtures with their own Compose infrastructure. Protected AWS, GitHub and Atlassian provider acceptance remains outside this guide. [Secret foundation](../../docs/milestone-6/m6.11a-secret-management-foundation.md) |

The root [package scripts](../../package.json), [CI service recipes](../../.github/workflows/ci.yml) and [known issues](../KNOWN-ISSUES.md) distinguish local suites from provider or deployment acceptance. Preserve isolated Compose namespaces and follow the linked teardown procedure. The `real:unsupported` script exits unsuccessfully by design.
