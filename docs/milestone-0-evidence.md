# Milestone 0 Test Evidence

## Passing commands

- `pnpm test` - passed workspace Vitest suites, including contracts, application, LangGraph, MSW, and Fastify.
- `pnpm test:contract` - passed 4 contract tests and 4 simulated API tests.
- `pnpm test:e2e:mock` - passed 2 Playwright tests.
- `pnpm test:e2e:simulated` - passed 2 Playwright tests.
- `pnpm typecheck` - passed all workspace packages.
- `pnpm lint` - passed strict TypeScript lint/typecheck scripts.
- `pnpm build` - passed all package and app builds.

## Graph evidence

The LangGraph test executed an actual compiled two-node graph with an ordered `toolNode` and `finishNode`. The tool call/result are deterministic scripted structured values and contain no network call.
