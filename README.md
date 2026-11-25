# AgentContext

AgentContext is an offline-first, contract-first TypeScript monorepo. Milestone 0 establishes the foundation, browser mock, local simulated API, and LangGraph smoke test.

## Requirements

- Node.js 22.19 or newer
- pnpm 10.26 or newer
- Playwright Chromium for E2E

## Setup

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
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
  Mock --> Service[Shared AgentService]
  API --> Service
  Service --> Repository[AgentRepository port]
  Repository --> Memory[InMemory repository]
  Graph[LangGraph smoke graph] -->|Milestone 0 only| API

  Contracts[Zod + ts-rest contracts] --> Client
  Contracts --> Mock
  Contracts --> API
```

The mock and simulated transports share the same application service and in-memory adapter. MSW and Fastify validate shared Zod schemas and typed error envelopes. The web bundle excludes the Fastify server and LangGraph runtime.

## Architecture decisions

- [ADR 001: Contract-first monorepo](docs/adr/001-contract-first-monorepo.md)
- [Contract parity report](docs/contract-parity.md)
- [Milestone 0 test evidence](docs/milestone-0-evidence.md)

## Demo principal

Use the demo principal selector in the Agents screen. `owner` may access Platform and Restricted; `editor` and `viewer` may access Platform. This header is demo-only and must not be interpreted as production authentication.