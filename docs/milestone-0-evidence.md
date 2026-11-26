# Milestone 0.1 evidence

## Local verification (Windows, Node 22.19, pnpm 10.26)

- `pnpm install --frozen-lockfile`: passed with an existing dependency store;
  a separate clean-clone install has not been run locally.
- `pnpm test`: 24 Vitest tests passed (4 schema, 4 application,
  1 LangGraph, 15 HTTP). Domain and adapter packages have no standalone tests.
- `pnpm test:contract`: 4 schema and 15 HTTP tests passed. Seven identical
  scenarios run against both transports; one additional MSW test rejects an
  unhandled request.
- `pnpm test:e2e:mock` and `pnpm test:e2e:simulated`: 2 Playwright tests each,
  asserting both the UI mode and health endpoint mode.
- `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm check:boundaries` and
  `pnpm check:openapi`: passed.
- `pnpm dev:simulated`: local web proxy returned simulated health.

The LangGraph test executes a compiled two-node graph without network calls.
The GitHub Actions workflow runs the validation on Ubuntu 24.04 and Windows; see
the PR checks for the actual hosted run outcome. Ubuntu is pinned because
Playwright 1.55 does not support the Ubuntu 26.04 `ubuntu-latest` runner.

## Limitations

The demo principal is client-supplied and is not authentication. State is local,
ephemeral and shared by users of one simulated API process. The in-memory
atomicity guarantee depends on JavaScript's synchronous mutation before the
promise resolves; a future database adapter must enforce uniqueness in storage.
Full IAM, durable adapters and the full agent runtime are deferred.
