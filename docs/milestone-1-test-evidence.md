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
compliance. At the time of this local run, hosted GitHub Actions results, the
pull request and independent architectural review were outstanding. See the
[contract parity report](./contract-parity.md) and
[security limitations](./milestone-1-demo-security.md).

## Startup readiness follow-up

On 2026-11-26, the M1 pull-request CI run passed on Linux and Windows, while
the separate Windows push run timed out waiting for the runtime marker on its
first mock-mode navigation. A startup race is suspected but not confirmed.
The follow-up readiness changes passed local web typecheck, lint and build;
both browser suites passed 11 tests with one mode-specific skip each. These
include a six-second mock worker startup delay and a simulated session-loading
check. The follow-up commit `a5cb79d` subsequently passed the
[Linux and Windows pull-request CI run](https://github.com/thepembeweb/agentcontext/actions/runs/45772808699).

## Close-out remediation evidence

The independent review assessed `db1f9abf8dd62ba72a9b96515163e8ecdc886b7c`
as a conditional pass. After the close-out changes, local Windows verification
on 2026-11-26 produced:

| Command | Result |
|---|---|
| `pnpm test` | Passed 158 tests: contracts 7, adapters 23, application 64, demo runtime 8, API 55 and LangGraph 1. |
| `pnpm test:contract` | Passed 7 contract and 55 API tests, including both transports. |
| `pnpm test:e2e:mock` | Passed 15; 2 tests skipped because they apply only to simulated mode. |
| `pnpm test:e2e:simulated` | Passed 16; 1 test skipped because it applies only to mock mode. |
| `pnpm typecheck`, `pnpm lint`, `pnpm build` | Passed. |
| `pnpm check:boundaries`, `pnpm check:openapi` | Passed. |

The workspace-scope tests include access classification, workspace audit
isolation and direct denial versus filtered results. Browser coverage includes
session revocation, an incorrect password, and a delayed response across an
identity change. See the [acceptance checklist](./milestone-1-acceptance.md)
for screenshots and outstanding approval. Implementation commit
`39cb75b3258a2c14cb5ebb1bed6564d29a4d72ad` passed the
[Linux and Windows pull-request CI run](https://github.com/thepembeweb/agentcontext/actions/runs/45776754549).
The final documentation revision and its hosted CI are identified by the
commit and run on the
[pull request checks](https://github.com/thepembeweb/agentcontext/pull/2/checks);
the exact final SHA and run are also provided in the handoff. A commit cannot
embed its own resulting SHA in its tracked contents.

The subsequent Windows push run
[timed out](https://github.com/thepembeweb/agentcontext/actions/runs/45777937970)
in the malformed-JSON HTTP test. The test and nearby scenarios now reuse
authenticated sessions instead of repeatedly hashing passwords; their assertions
and timeout remain unchanged. The updated HTTP suite passed locally: 45 tests
across mock and simulated modes. The timeout's precise cause is unconfirmed.
