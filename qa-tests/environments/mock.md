# Browser mock

For the QA profile, run `pnpm qa:seed --profile full` and `pnpm qa:dev:mock`, then open `http://127.0.0.1:5183/`. Sign in as `qa-owner@example.test` or an applicable fixture persona. Approvals and tasks profiles require Simulated. See the [QA seed operator guide](../seed-operator-guide.md).

From the repository root, install frozen dependencies as described under [Setup](../../README.md#setup). Run:

```powershell
pnpm dev:mock
```

Open `http://127.0.0.1:5173/` when the Vite console reports it. Use the URL reported by Vite if the port is already in use. Wait for **Welcome back**. Mock creates the synthetic [organisation owner](../fixtures/personas.md) automatically. Sign in with **Email**, **Password**, and **Sign in**. To switch, open the top-bar menu labelled with the current display name and use **Sign out**, then sign in as the next actor in the same page. Keep the page open between actors and between dependent tests.

Requests use the canonical API contract through [browser MSW](../../packages/mock-handlers/src/index.ts). Data, sessions and operational clock are page-local. Separate tabs and browser profiles initialize independent fixture state. Reloading loses the session, fixture mutations and mock-only persistent identities. Use a fresh page for the initial baseline. To load a specific scenario, use the supported [Demo environment procedure](simulated.md#load-reset-and-switch-users) in the same page. Scenario load/reset preserves mock persistent owner data for that page and replaces its current operational generation.

Browser execution is labelled replay. Use it for supported UI, document workflows and access filtering. Native Jira dispatch, scheduled Scout anomaly, metrics outage and conflicting-documentation scenarios require simulated mode. Browser-local authentication and access filtering exercise application logic inside the fixture and provide no separate server security boundary. No API process or provider account is needed. See the [mock startup regression](../../apps/web/tests/startup.spec.ts).
