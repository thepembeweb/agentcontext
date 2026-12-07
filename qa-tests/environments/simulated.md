# Simulated Fastify and React

For the preconfigured QA composition, run `pnpm qa:seed --profile full`, `pnpm qa:inspect`, and `pnpm qa:dev:simulated`. Open `http://127.0.0.1:5183/` and sign in as `qa-owner@example.test` with the public demo password. The QA API uses port 3011 by default. See the [QA seed operator guide](../seed-operator-guide.md). The steps below describe ordinary Simulated with a separately bootstrapped test identity.

Use the repository's Node.js 22.19.0 and pnpm 10.26.0 CI pins for reproducibility. Install frozen dependencies using [Setup](../../README.md#setup). Close other local AgentContext processes using ports 3001 or 5173 before starting. Use a new user-private directory outside Git for each identity-isolated run. For example, in an interactive Windows PowerShell terminal:

```powershell
$qaIdentityDir = Join-Path $env:LOCALAPPDATA ("AgentContext-QA-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $qaIdentityDir | Out-Null
$env:AGENTCONTEXT_BOOTSTRAP_PATH = Join-Path $qaIdentityDir 'bootstrap.json'
pnpm auth:bootstrap
pnpm dev:simulated
```

Before bootstrap, check the directory ACL and restrict access to your test account. Enter a synthetic email such as `qa-owner@example.test`, the display name `QA Owner`, and a new synthetic password in the hidden interactive prompts. Keep it private and record only the email in the run report. An existing path is refused by bootstrap. Start the server in the same shell so it inherits the override. The default path, if the override is omitted, is `~/.agentcontext/bootstrap.json`. Use the override for testing.

Fastify listens on `http://127.0.0.1:3001`. Open the web shell at `http://127.0.0.1:5173/`. Free port 5173 if Vite falls back to another port, because the API allows the default web origin in this startup. Wait for **Welcome back**, then sign in as the bootstrapped owner. Other fixture logins use the [public demo credentials](../fixtures/personas.md). Operational data and Scenario Lab controls are shared between browser sessions against the same server.

## Load, reset and switch users

1. Sign in as the current organisation owner. Open **Demo environment** and choose the named **Scenario** from the library. The [canonical manifest](../../packages/demo-runtime/src/scenario-manifests.ts) maps visible names to IDs.
2. Select **Load scenario** and accept the browser confirmation. For the current scenario select **Reset demo**, then **Confirm reset**. Wait for **Welcome back**. Other sessions are invalidated too. Record the scenario, manifest version and generation before switching away from the owner when useful.
3. Sign in as the case's persona. To switch actors, open the display-name menu, choose **Sign out**, then sign in normally. In Simulated only, a separate browser profile can observe the same operational state with an independent session. This is useful for approval, revocation and authority-withdrawal cases.
4. When finished, return to the owner and reset the scenario or load **Healthy organisation**. Stop the processes with Ctrl+C at the end of the run. Use a new isolated identity path for a later blank identity run. Preserve the original path if follow-up evidence is needed.

The identity file retains the bootstrap account, owner-derived persistent identities and ownership audit events. Other identities, operational fixtures, sessions and clock state are recreated on reset or restart. Fastify runs compiled synthetic graph and refinery execution with a process-local worker. In-flight runs and task schedules do not survive this server restart. Use a single simulated API for each identity file. After an unclean exit see the [README lock guidance](../../README.md#demo-sign-in). [API bootstrap](../../apps/api/src/auth-bootstrap.ts), [server composition](../../apps/api/src/server.ts), [Scenario Lab](../../docs/milestone-5/m5.10-scenario-lab.md).
