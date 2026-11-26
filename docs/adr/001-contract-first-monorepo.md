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

## Milestone 1 implementation (in progress)

- Shared transport operations are grouped by domain; each group receives only its
  own dependencies, while the central executor retains contract coverage,
  response validation and error mapping.
- The MSW route factory supports GET, POST, PUT, PATCH and DELETE, carries query
  parameters and request bodies, and rejects unsupported methods explicitly.
- Dependency checks validate development dependencies independently, parse
  source imports with TypeScript, and prohibit external runtime dependencies
  and imports in the domain and application layers.
- A session repository port and an in-memory implementation enforce unique
  session IDs and token hashes, expiration, and revocation. Server-only scrypt
  and random-token adapters implement the cryptographic ports. Scrypt uses
  N=32768, r=8 and p=3 as an Argon2id alternative available in Node; production
  deployment still requires an independent security review and appropriate
  operational controls.
- Shared authentication, throttling, audit, password/session rotation, cookies
  and CSRF checks are connected to both transports. Protected routes use
  authenticated sessions, not the Milestone 0.1 demo principal header.
  Bootstrap and the limited durable-owner exception are described in
  [ADR 003](./003-organisation-identity-persistence.md).
- The shared policy applies resource denies before role and grant allows and
  does not permit resource grants for administrative actions.
  Organisation-owner administration is defined in
  [ADR 002](./002-organisation-administration.md).
- The workspace and resource-grant services use shared policy
  decisions and atomic in-memory workspace, membership, account-provisioning,
  grant and audit writes. Only existing agents can currently be grant targets;
  other resource types remain a future extension.
  Authorised mutations carry a revision of policy state; an adapter rejects
  a write if that state changed after authorisation. Future durable adapters
  must check and update this revision atomically with the mutation, and all
  policy-relevant writes must advance it. The in-memory global revision is
  conservative: unrelated concurrent changes can require a retry.
- Workspace-owner safeguards count only active users who do not need a password
  change. Removed membership records can be reactivated with the same ID;
  existing resource grants remain stored and can apply again after reactivation.
  These services are connected to both HTTP transports and agent management.

The browser mock is not a security boundary, and the simulated backend remains
local development software, not production IAM. Milestone 1 delivery and
independent review remain outstanding.
