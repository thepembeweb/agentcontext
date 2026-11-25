# ADR 001: Contract-First Monorepo

## Status

Accepted for Milestone 0.

## Context

The repository was empty apart from specifications and required an infrastructure-free foundation supporting both browser mock and local simulated execution.

## Decision

- Use a single pnpm/Turborepo monorepo.
- Use Zod as the canonical schema source and ts-rest for route contracts and OpenAPI generation.
- Put the shared Agent application service behind a repository port.
- Use MSW in browser mock mode and Fastify in simulated mode.
- Keep LangGraph smoke execution in an independent browser-safe package.
- Use deterministic synthetic data, clock, and ID generation.

## Consequences

- Milestone 0 has one shared business rule implementation and transport-specific validation.
- Browser bundles remain independent of Node/Fastify.
- Real IAM, MongoDB, AWS, and external model adapters are deferred.

## Milestone 0.1 hardening

- The ts-rest router is the operation inventory for Fastify, MSW, the client,
  OpenAPI and contract coverage; a shared browser-safe transport executor validates
  complete requests and declared response envelopes.
- Asynchronous workspace and agent ports allow future durable adapters. Agent
  insertion must atomically enforce case-insensitive name uniqueness per workspace.
- The explicitly supplied demo principal is checked by an injected authorization
  port. Demo policy separates read from create; it is not authentication or IAM.
- A demo-only scenario controller owns reset and deterministic ID state.

## Milestone 1 groundwork (in progress)

- Shared transport operations are grouped by domain; each group receives only its
  own dependencies, while the central executor retains contract coverage,
  response validation and error mapping.
- The MSW route factory supports GET, POST, PUT, PATCH and DELETE, carries query
  parameters and request bodies, and rejects unsupported methods explicitly.
- Dependency checks validate development dependencies independently, parse
  source imports with TypeScript, and prohibit external runtime dependencies
  and imports in the domain and application layers.

This groundwork does not implement Milestone 1 authentication or IAM. The
Milestone 0.1 demo principal is still in use until the session architecture is
implemented.
