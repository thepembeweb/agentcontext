# Master architecture
## Scope and decisions
One pnpm/Turborepo monorepo, React/TypeScript web, Fastify API, LangGraph JS, MongoDB and AWS production adapters, OpenAI production model. Three pillars: Knowledge, Agents, Governance. Single organisation, multiple users and workspaces; initial AWS scope one account, multiple regions. No hosted identity provider. These are proposed implementation baselines, not a verified description of existing code.
## Runtime modes
- Browser mock: MSW intercepts HTTP; browser-safe stateful handlers; no server. Unsupported server-only features explicitly marked unavailable, never fake successful execution.
- Simulated (primary release): actual Fastify server, real graphs and policies, in-memory adapters, deterministic models, no external credentials. MSW used for frontend tests, not to intercept the local API by default.
- Real: same API and core, real adapters, durable state. Fail startup on missing required dependencies; never silently use mocks.
## Layout
```text
apps/web
apps/api
apps/worker (when needed)
packages/contracts
packages/api-client
packages/domain
packages/application
packages/ports
packages/adapters-mock
packages/mock-handlers
packages/mock-fixtures
packages/agent-framework
packages/agent-catalog
packages/knowledge-core
packages/rag-engine
packages/identity-access
packages/governance
packages/evaluations
packages/adapters-mongodb (later)
packages/adapters-aws (later)
packages/adapters-openai (later)
packages/adapters-connectors (later)
infrastructure/cdk (later)
specs/
```
Create packages only when used. Dependency direction: web -> client -> contracts; transports -> application -> domain/ports; composition root -> concrete adapters. Domain never imports transport or adapters. Keep browser entrypoints free of Node-only dependencies. Knowledge access through authorised service/API, not direct cross-workspace database reads. API and worker independently deployable; start with modular monolith. Use dependency injection with explicit constructors and composition roots. Separate DTOs from persistence documents. Record ADRs for deviations.
## Release boundaries
First release is infrastructure-free; all three pillars connected by one incident workflow. Production durability, real connectors, cloud deployment and live-model quality are later gates. Existing repo must be audited before migration; do not overwrite it blindly.

## AWS connector V1
Organisation-owned shared AWS connector, one account/read-only profile and multiple regions; explicit workspace shares and user/tool permissions. Guided CloudFormation IAM role + External ID setup, no permanent customer credentials. See [AWS connector V1](11-aws-connector-v1.md).

## Workspace connector access modes
Managed (default) uses explicitly shared organisation connectors; Independent uses workspace-owned provider-supported credentials. Both workspace types use the same resolver, policy and provider ports. Resource Groups optional; direct resource bindings supported. M2 adds mode and simulated knowledge connectors; M3 agent bindings and AWS simulation; live adapters M6. See [connector access modes](12-connector-access-modes.md).

## Execution planes
Reasoning, Orchestration, Action and State are logical runtime boundaries with cross-cutting Governance. Modular simulation first; separate live trust boundaries and scaling as justified. See [runtime infrastructure RFC](13-agent-runtime-execution-infrastructure.md).
