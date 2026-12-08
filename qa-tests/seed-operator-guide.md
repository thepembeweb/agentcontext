# QA seed operator guide

Use Node.js 22.19.0 and pnpm 10.26.0. Run `pnpm install --frozen-lockfile` from the repository root.

## First startup

Run these commands from the repository root in a shell without normal bootstrap, database or external provider configuration. QA creates a separate namespace under the current OS account. See the [profile inventory](fixtures/sample-data.md) before choosing a profile.

```powershell
pnpm qa:validate
pnpm qa:seed --profile full
pnpm qa:inspect
pnpm qa:dev:simulated
```

Open `http://127.0.0.1:5183/`. The Simulated API listens on loopback port 3011. Sign in as **QA Owner** using `qa-owner@example.test` and the [intentionally public synthetic demo password](../README.md#demo-sign-in). Use the same demo password for the listed fixture personas unless a test changes their credentials. Use separate browser profiles if ordinary AgentContext and QA run together, since web cookies can be shared across ports on the same host.

```powershell
pnpm qa:dev:mock
```

Stop Simulated with Ctrl+C and wait for it to exit before starting Mock with the default ports. Open the same URL for Mock. Mock starts a new browser-local generation per page. It supports labelled replay and uses the same expected personas and scopes for shared capabilities. The `approvals` and `tasks` profiles require Simulated. Simulated shares one operational generation across browser sessions and retains the isolated identity and organisation policy on restart.

`qa:seed` establishes the selected startup configuration and the isolated owner. Preparation runs on startup. Use `qa:seed --profile full --dry-run` to preview initialization and `qa:inspect --json` for machine-readable fixture expectations. Inspect reports configured expectations and lock presence, which can also indicate an interrupted runtime. For the active scenario, generation and completed preparation, use the existing owner-authorized Scenario Lab response. Its receipt describes generation creation. Use current account and workspace APIs to check authority after manual changes. `qa:validate` checks the profile registry, relationships and catalogue references. The [test matrix](TEST-MATRIX.md) keeps manual outcomes separate.

## Switch QA personas

1. Sign in normally as QA Owner and open **DEVUI** in the bottom-right corner.
2. In **Users**, search by display name, synthetic email or testing purpose. Select **Switch to** for an available persona. The session changes on the same page and the synthetic application state stays in the current generation.
3. Reopen **DEVUI** to verify the actual account and organisation role. Open **Workspaces** and pick an available workspace. Administrative visibility and resource access are shown separately. A persona such as Emma can sign in and have zero workspace memberships.
4. Use **Return to QA Owner** to sign in as the default fixture identity. After an ownership transfer, that fixture may have the organisation-member role.
5. If a switch is waiting for a sign-in or sign-out response, wait for the transition to settle. If **Retry sign out** appears, use it to verify the browser session before signing in. Use the normal sign-in screen with the account’s current password when prompted. Exercise Temporary User and Suspended User through normal sign-in.

The **Debug** tab shows the configured profile, active scenario, generation and its applied or skipped preparation. Its copy action includes synthetic environment and actual role context. The preparation receipt describes generation creation.


## Use Scenario Lab from DEVUI

Open **DEVUI** in the bottom-right corner while signed in as an actual organisation owner. Workspace ownership alone is insufficient. **Users**, **Workspaces**, and the safe **Debug** context remain available to signed-in QA members. **Return to QA Owner** uses normal credentials and the account's actual role. An ownership transfer can leave the default fixture account without control access.

1. In **Scenarios**, use **Category** and **Scenario** to browse the canonical library. Check the **Journey modes**, fixture personas, workspace context and expected outcome. An applicable **Configured profile variant** is marked in the preview. Mock can load fixtures for some Simulated journeys and displays the native execution requirement.
2. Choose **Load scenario**, review the scenario, generation and revision, and choose **Confirm load**. Use **Cancel** to keep testing in the current generation. To restore the active scenario's operational fixtures, choose **Reset current scenario**, then **Confirm reset**.
3. Sign in normally at **Welcome back** after either replacement. All sessions in the replaced environment end and old in-flight work is retired. Isolated persistent identities and applicable organisation policies survive. Use **Users** and **Workspaces** to hand off to the required test persona after signing in.
4. In **Clock**, read **Operational time (UTC)**. Use **Advance 5 minutes**, **Advance 15 minutes**, **Advance 1 hour**, **Advance 1 day**, or enter 1–1440 whole **Custom minutes** and choose **Advance custom interval**. **Advance to my next occurrence** requires an active occurrence within the next day that the signed-in owner can read in the selected agent workspace. Consult **Triggers**, **Scouts**, **Tasks**, **Executions**, **Notifications**, or **Trace Explorer** to see actual work. The clock change can admit synthetic work, which settles through the worker.
5. In **Faults**, select a **Provider fault** and **Matching attempts** from 1–32 or **Until cleared**, then choose **Activate fault**. Read **Active faults** after an affected workflow consumes a rule. Use **Clear** followed by the fault ID, **Clear all faults**, or **Restore default faults**. A restored scenario default can become active again. Run a fresh feature attempt after clearing and retain the old run as evidence.

Use **Refresh control state** when asked to review a changed revision. Close a stale confirmation and review the current scenario again before deliberately retrying. If a replacement response was interrupted, use **Check current session** when available. Sign in normally if prompted. Reopen **DEVUI** and wait for fixture verification, then check the active scenario, generation, operational time and faults before deliberately retrying. An interrupted response can follow a committed replacement. **Debug** includes the current authorized revision, clock, faults and recent activity when available.

The **Demo environment** page offers the same Scenario Lab operations. Scenario replacement retains the configured QA profile. Use the next section to change that startup profile.

## Record and export results

Open **DEVUI → QA** after verifying the current persona, workspace and fixture. **Tests** and **Journeys** show their documented prerequisites and expected results. Start a local session, add the entry, perform the application steps and record the actual outcome. **Results → Download Markdown report** exports the current page's evidence. Review the file before sharing. Export before reloading or stopping the runtime. Follow the [interactive runner guide](runner-guide.md) for handoffs, corrections and fixture changes.

## Switch profiles and reset

Stop the current QA command with Ctrl+C and wait for it to exit. Close or refresh QA browser pages after restart. Choose the desired profile and type `reset` at the prompt.

```powershell
pnpm qa:reset --profile full
pnpm qa:dev:simulated
```

Use `--yes` for a noninteractive confirmed reset. Reset replaces the startup profile in the isolated namespace and starts fresh operational fixtures on the next launch. It preserves the identity binding, isolated owner password, persistent owner-derived accounts, organisation policies and ownership audit. In a running QA app, an organisation owner can use **DEVUI → Scenarios** or **Demo environment** to load an applicable [variant](fixtures/sample-data.md). That replaces the operational generation and invalidates old sessions. The configured profile remains selected when an alternate scenario skips its base preparation. Returning to the base scenario recreates that preparation. To get back to the configured profile baseline, restart the QA app.

## Recover an unbound QA namespace

QA-001B-R01 uses namespace marker version 2 and a paired initialization ID in the local QA identity file. A pre-R01 namespace cannot establish that pairing. Inspection, reset and startup refuse it, and a different identity copied into a bound namespace is also refused.

1. Stop all QA processes and confirm that the fixed `~/.agentcontext-qa` directory is the intended disposable QA namespace, belongs to your OS account, and has no active lock or redirected path.
2. If you elect to start fresh, move that verified directory to a new private backup name in the same OS home. Keep its marker and identity together. Preserve the normal `~/.agentcontext/bootstrap.json` separately.
3. Run `pnpm qa:seed --profile full` to create a fresh bound identity. The prior credentials and account changes stay in the backup. Retain the backup with private access if you need it for investigation with the corresponding reviewed code.

## Troubleshooting

| Symptom | Action |
|---|---|
| Invalid namespace, missing marker or reset refusal | Inspect the fixed `~/.agentcontext-qa` directory. Use an ordinary OS-owned profile home and ordinary directories and files. Existing unmarked directories, redirected paths and external configuration are refused. |
| Active identity or QA lock | Stop the QA startup command. If an interrupted launch left a lock, verify its recorded process has exited, identify the separate identity lock if present, and have the account owner recover the specific lock inside the isolated QA setup. Inspect the identities and directory before retrying. |
| Profile or fixture version mismatch | Use the supported reset procedure for a different profile. Retain incompatible-version data for inspection. For a pre-R01 or mismatched binding, use the recovery procedure above after verifying the directory. |
| Port conflict | Set `AGENTCONTEXT_QA_WEB_PORT` or `AGENTCONTEXT_QA_API_PORT` in the launching shell. QA requires distinct loopback ports. |
| Missing persona or unsupported runtime | Check `pnpm qa:inspect` for the profile, scenario variants and expected roles, then sign in with an available account. Current session and IAM state govern actual access. |
| Interrupted preparation | Run `qa:inspect`. If no namespace was published and no lock is held, rerun seed. An interrupted first seed may leave a private sibling staging directory containing incomplete synthetic data. Start the runtime again after resolving any identity or policy conflict. |

The default namespace is resolved from the current OS account. POSIX requires private modes, current UID ownership and single-link files. Windows uses the current user's profile ACL inheritance. Check the profile ACL if administrators have customized it. Node's POSIX mode bits do not enforce Windows ACL ownership. Namespace checks reject junctions, symlinks and unexpected real paths. Locks are cooperative under the current OS account.
