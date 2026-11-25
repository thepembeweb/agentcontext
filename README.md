# AgentContext

AgentContext is an offline-first, contract-first TypeScript monorepo. Milestone 0.1 hardens the foundation, browser mock, local simulated API, and LangGraph smoke test.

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

Simulated mode runs the local Fastify API and React shell:

```powershell
pnpm dev:simulated
```

Real mode is intentionally unavailable:

```powershell
pnpm real:unsupported
```

## Validation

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
  application/         Shared Agent application service
  adapters-mock/       Stateful deterministic in-memory repository
  transport/           Shared contract-driven HTTP execution and validation
  mock-handlers/       Browser-safe MSW handlers
  agent-framework/     LangGraph smoke graph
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
  Transport --> Service[Shared AgentService]
  Service --> Repository[AgentRepository port]
  Repository --> Memory[InMemory repository]
  Graph[Independent LangGraph smoke graph]

  Contracts[Zod + ts-rest contracts] --> Client
  Contracts --> Mock
  Contracts --> API
```

Fastify and MSW register methods and paths from the ts-rest contract and share a
browser-safe executor for request and response validation. The typed client also
uses the contract. Agent and workspace ports are asynchronous; the repository
atomically enforces workspace-scoped, case-insensitive name uniqueness. State is
shared between users of one simulated server, resettable and lost on restart;
browser mock state is local to the page. These are development modes only.

## Architecture decisions

- [ADR 001: Contract-first monorepo](docs/adr/001-contract-first-monorepo.md)
- [Contract parity report](docs/contract-parity.md)
- [Milestone 0 test evidence](docs/milestone-0-evidence.md)

## Demo principal

Use the demo principal selector in the Agents screen. The explicit `x-demo-principal`
header is required for protected operations: `owner` can read and create in both
workspaces and reset the demo; `editor` can read and create in Platform; `viewer`
can read Platform only. Missing or invalid values return 401. This client-supplied
header is demo-only and is not production authentication.