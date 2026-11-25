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
