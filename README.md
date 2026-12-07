# AgentContext

AgentContext is an offline-first, contract-first TypeScript monorepo. The simulated application connects the Knowledge Workspace, profile management and two compiled LangGraph agents. The [M3 demonstration guide](docs/milestone-3/m3-demo-guide.md) walks through publishing knowledge, sharing a synthetic AWS resource and inspecting the resulting answer or investigation.

## Requirements

- Node.js 22.19 or newer
- pnpm 10.26 or newer
- Playwright Chromium for E2E

## Setup

```powershell
pnpm install --frozen-lockfile
pnpm --filter @agentcontext/web exec playwright install chromium
```

## Run modes

Mock mode has no API server:

```powershell
pnpm dev:mock
```

Simulated mode runs the local Fastify API and React shell. First create the
local organisation owner once with an interactive password:

```powershell
pnpm auth:bootstrap
pnpm dev:simulated
```

Open **Demo environment** as the organisation owner to load a scenario, advance the shared operational clock or inject a bounded synthetic fault. For a native Scout journey and retrieval evaluation, see the [Scenario Lab guide](docs/milestone-5/m5.10-scenario-lab.md).

Real mode is intentionally unavailable:

```powershell
pnpm real:unsupported
```

## Manual QA

Use the [manual QA catalogue](qa-tests/README.md) for isolated test setup, cases and evidence templates. The [user journeys](user-journeys/README.md) cover role handoffs and expected outcomes. See the [QA-001 engineering specification](specs/engineering/qa-001-developer-testing-experience.md) for package scope.

## Validation

Hosted validation, exact-candidate acceptance and rollout instructions are in the [CI engineering guide](docs/engineering/eng-001-ci-performance-optimization.md).

```powershell
pnpm test
pnpm test:contract
pnpm test:e2e:mock
pnpm test:e2e:simulated
pnpm typecheck
pnpm lint
pnpm check:boundaries
pnpm check:openapi
pnpm build
```

Generate the OpenAPI document:

```powershell
pnpm --filter @agentcontext/contracts generate:openapi
```

## Repository structure

```text
apps/
  api/                 Fastify simulated composition root
  web/                 React shell and Playwright E2E
packages/
  contracts/           Zod + ts-rest canonical API contracts
  api-client/          Typed browser/server API client
  domain/              Framework-neutral domain types
  ports/               Repository and infrastructure interfaces
  application/         Shared IAM, governance, workspace and agent services
  adapters-mock/       Stateful in-memory adapters and transaction boundaries
  demo-runtime/        Shared synthetic fixtures and runtime composition
  transport/           Shared contract-driven HTTP execution and validation
  mock-handlers/       Browser-safe MSW handlers
  agent-framework/     Compiled LangGraph runtime, recovery and evidence validation
specs/                  Authoritative architecture and milestone specs
docs/                   Milestone evidence and ADRs
.github/workflows/ci.yml
```

## Architecture

```mermaid
flowchart LR
  UI[React + TanStack Query] --> Client[Typed API client]
  Client -->|MSW in browser| Mock[Mock handlers]
  Client -->|HTTP| API[Fastify API]
  Mock --> Transport[Shared contract executor]
  API --> Transport
  Transport --> Service[Shared application services and policy]
  Service --> Repository[Async repository ports]
  Repository --> Memory[In-memory adapters]
  API --> Identity[Local owner identity file]
  API --> Worker[Process-local execution worker]
  Worker --> Graph[Compiled LangGraph]
  Graph --> Gateways[Model and protected Tool Gateways]
  Gateways --> Memory

  Contracts[Zod + ts-rest contracts] --> Client
  Contracts --> Mock
  Contracts --> API
```

Fastify and MSW register methods and paths from the ts-rest contract and share a
browser-safe executor for request and response validation. The typed client also
uses the contract. Agent and workspace ports are asynchronous; the repository
atomically enforces workspace-scoped, case-insensitive name uniqueness. State is
shared between users of one simulated server. The organisation and persistent
owner-derived accounts and ownership audit events persist locally; other state
is resettable and lost on restart. Browser mock state is local to the page.
These are development modes only.

The [M3 integration report](docs/milestone-3/m3.14-integration-acceptance.md) records coverage of IAM, workspace boundaries, execution and protected results. Use synthetic credentials in browser mock mode.

## Architecture decisions

- [ADR 001: Contract-first monorepo](docs/adr/001-contract-first-monorepo.md)
- [ADR 002: Organisation administration](docs/adr/002-organisation-administration.md)
- [ADR 003: Organisation identity persistence](docs/adr/003-organisation-identity-persistence.md)
- [Milestone 1 IAM specification](docs/milestone-1-iam.md)
- [Logical data model](docs/milestone-1-data-model.md)
- [Demo guide and security limitations](docs/milestone-1-demo-security.md)
- [Milestone 1 local test evidence](docs/milestone-1-test-evidence.md)
- [Milestone 1 acceptance criteria](docs/milestone-1-acceptance.md)
- [Contract parity report](docs/contract-parity.md)
- [Generated OpenAPI](packages/contracts/openapi.json)
- [Milestone 0 test evidence](docs/milestone-0-evidence.md)

## Isolated QA profiles

Use `pnpm qa:seed --profile full`, `pnpm qa:inspect`, then `pnpm qa:dev:simulated` or `pnpm qa:dev:mock`. The QA owner signs in as `qa-owner@example.test` using the public synthetic demo password below. Use the [QA seed operator guide](qa-tests/seed-operator-guide.md) for profile selection, ports and confirmed reset.

## Demo sign-in

Browser mock users include `olivia@example.test` (organisation owner) and
`daniel@example.test` (workspace owner), with password
`Synthetic-demo-password-2026!`. Simulated mode uses the email and password
chosen at bootstrap for the initial owner; other seeded users use the synthetic
password until their credentials are changed. These fixture credentials are public.

The identity file defaults to `.agentcontext/bootstrap.json` in the user's home
directory; `AGENTCONTEXT_BOOTSTRAP_PATH` can select another location. Keep it
outside Git or in an ignored directory. Restrict its directory and file ACLs to
the current user; POSIX creation modes do not configure Windows ACLs. The API
fails closed if the file is missing, corrupt, externally changed or locked.
Only one simulated server may use a given file. A crash can leave a `.lock`
file; after verifying no server is using it, an operator must explicitly remove
that lock before restarting. Do not delete the identity file to resolve a lock.

Organisation owners can manage users, revoke sessions, reset eligible
credentials and inspect organisation audit events through the API. Reset
returns a temporary password once and revokes existing sessions; the recipient
must change it before accessing resources. Changes that would remove the last
usable durable organisation or active workspace owner are rejected. Promoted
organisation owners and their subsequent account and credential changes remain
in the identity file even after demotion or suspension.
Resource grants and effective access are managed by active workspace owners,
including organisation owners only after they join the workspace.
Active users may update their own display name without organisation-wide
user-management privileges.

### Demo scenarios

Sign in as the organisation owner and open **Demo environment** to inspect
accounts, select a scenario, load it or reset the current scenario. Loading or
resetting restores ephemeral fixtures and signs out every session; persistent
identities and ownership audit events are retained. To switch users, sign out
and authenticate normally. The new-organisation scenario starts with persistent
identities and no workspaces.
The remaining scenarios use the seeded organisation. The two agent scenarios provide published knowledge and verified AWS scopes, and the indexing-failure scenario exercises publication recovery. The IAM scenarios cover
healthy, restricted-user, suspended-account, temporary-password,
cross-workspace-denial and explicit-resource-denial journeys. Fixture users
use the synthetic password above, including the invited temporary user. A
configured bootstrap owner instead uses the locally configured credentials.
Persistent browser mock identities survive demo reset but not a page reload;
persistent simulated identities survive reset and server restart. Successful
sign-ins update the account's last-login timestamp; authenticated session
activity is tracked in memory and does not survive reset or restart.

The application shell exposes workspace selection, membership administration,
user management, permission inspection, agent resource grants and audit
filtering in both demo modes. Administrative actions remain subject to the
shared API authorisation policies; browser mock mode is not a security boundary.
Temporary passwords are displayed once;
closing the dialog clears them from the screen. Later-milestone features are
labelled planned and are not operational.
