# QA seed operator guide

Use Node.js 22.19.0 and pnpm 10.26.0. Run `pnpm install --frozen-lockfile` from the repository root.

## First startup

```powershell
pnpm qa:seed --profile full
pnpm qa:inspect
pnpm qa:dev:simulated
```

Open `http://127.0.0.1:5183/`. The Simulated API listens on loopback port 3011. Sign in as **QA Owner** using `qa-owner@example.test` and the [intentionally public synthetic demo password](../README.md#demo-sign-in). Use the same demo password for the listed fixture personas unless a test changes their credentials. Use the display-name menu to sign out and then sign in normally. Use separate browser profiles if ordinary AgentContext and QA run together, since web cookies can be shared across ports on the same host.

```powershell
pnpm qa:dev:mock
```

Mock starts a new browser-local generation per page. It supports labelled replay and uses the same expected personas and scopes for shared capabilities. The `approvals` and `tasks` profiles require Simulated. Simulated shares one operational generation across browser sessions and retains the isolated identity and organisation policy on restart.

`qa:seed` establishes the selected startup configuration and the isolated owner. Preparation runs on startup. Use `qa:seed --profile full --dry-run` to preview initialization and `qa:inspect --json` for machine-readable fixture expectations. Inspect reports lock presence, which can also indicate an interrupted runtime. `qa:validate` checks the profile registry, relationships and catalogue references. The [test matrix](TEST-MATRIX.md) keeps manual outcomes separate.

## Switch profiles and reset

Stop the current QA command with Ctrl+C and wait for it to exit. Close or refresh QA browser pages after restart. Choose the desired profile and type `reset` at the prompt.

```powershell
pnpm qa:reset --profile full
pnpm qa:dev:simulated
```

Use `--yes` for a noninteractive confirmed reset. Reset replaces the startup profile in the isolated namespace and starts fresh operational fixtures on the next launch. It preserves the isolated owner password, persistent owner-derived accounts, organisation policies and ownership audit. In a running QA app, the existing owner-authorized **Demo environment** control can load an applicable [variant](fixtures/sample-data.md). That replaces the operational generation and invalidates old sessions. To get back to the configured profile baseline, restart the QA app.

## Troubleshooting

| Symptom | Action |
|---|---|
| Invalid namespace, missing marker or reset refusal | Inspect the fixed `~/.agentcontext-qa` directory. Use an ordinary OS-owned profile home and ordinary directories and files. Existing unmarked directories, redirected paths and external configuration are refused. |
| Active identity or QA lock | Stop the QA startup command. If an interrupted launch left a lock, verify its recorded process has exited, identify the separate identity lock if present, and have the account owner recover the specific lock inside the isolated QA setup. Inspect the identities and directory before retrying. |
| Profile or fixture version mismatch | Use the supported reset procedure for a different profile. Retain incompatible-version data for inspection and use the matching code version or an explicit reviewed migration. |
| Port conflict | Set `AGENTCONTEXT_QA_WEB_PORT` or `AGENTCONTEXT_QA_API_PORT` in the launching shell. QA requires distinct loopback ports. |
| Missing persona or unsupported runtime | Check `pnpm qa:inspect` for the profile, scenario variants and expected roles, then sign in with an available account. Current session and IAM state govern actual access. |
| Interrupted preparation | Run `qa:inspect`. If no namespace was published and no lock is held, rerun seed. An interrupted first seed may leave a private sibling staging directory containing incomplete synthetic data. Start the runtime again after resolving any identity or policy conflict. |

The default namespace is resolved from the current OS account. POSIX requires private modes, current UID ownership and single-link files. Windows uses the current user's profile ACL inheritance. Check the profile ACL if administrators have customized it. Node's POSIX mode bits do not enforce Windows ACL ownership. Namespace checks reject junctions, symlinks and unexpected real paths. Locks are cooperative under the current OS account.
