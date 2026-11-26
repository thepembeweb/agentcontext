# Milestone 1: Local Test Evidence

## Environment and scope

Results below were observed locally on Windows on 2026-11-26 with Node
22.19.0 and pnpm 10.26.0. They cover the current uncommitted working tree,
not a hosted CI run or an independent security audit. No cloud credentials
or external services were used. A clean-clone installation and live TLS
deployment were not verified in this run.

## Results

| Command | Result |
|---|---|
| `pnpm test` | Passed: 155 Vitest tests across contracts (7), adapters (23), application (63), demo runtime (8), API (53) and LangGraph (1). The LangGraph task was cached in this run. |
| `pnpm --filter @agentcontext/agent-framework test` | Passed: 1 real compiled LangGraph smoke graph, rerun separately. |
| `pnpm test:contract` | Passed: 7 contract and 53 API tests, including the same HTTP scenarios in mock and simulated modes. |
| `pnpm --filter @agentcontext/api exec vitest run src/server.test.ts` | Passed: 43 HTTP tests after the final redaction assertions were added. |
| `pnpm test:e2e:mock` | Passed: 10 Playwright journeys. |
| `pnpm test:e2e:simulated` | Passed: the same 10 Playwright journeys against the local Fastify backend. |
| `pnpm typecheck`, `pnpm lint` | Passed across the workspace. |
| `pnpm check:boundaries`, `pnpm check:openapi` | Passed; generated OpenAPI matches the contract. |
| `pnpm build` | Passed after the preceding identity activity changes; the subsequent changes were tests and documentation only. |

The mock and simulated E2E suites ran sequentially because they use the same
ports. The isolated simulated E2E identity files were cleaned up. The logged
MSW unhandled-request error is intentional: the corresponding test verifies
that an unknown request fails closed.

## Coverage and limits

Shared HTTP tests cover authentication, CSRF, expiration and revocation,
forged role headers, account status, organisation and workspace boundaries,
membership changes, grant precedence, credential redaction and audit reads.
Repository and service tests cover uniqueness, concurrent writes, owner
safeguards, provisioning atomicity, credential rotation and reset. E2E covers
both workspace types, new and existing members, temporary password
replacement, workspace switching, editor/viewer behavior, grants, audit and
demo reset in both modes. Secure cookie formatting is tested separately; a
real HTTPS request and production deployment are not tested.

The tests do not establish production security, durability, performance or
compliance. Hosted GitHub Actions results, the pull request and independent
architectural review remain outstanding. See the
[contract parity report](./contract-parity.md) and
[security limitations](./milestone-1-demo-security.md).
