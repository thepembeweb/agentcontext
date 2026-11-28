# Demonstrate the simulated M3 product

Use **simulated** mode to collect new evidence. Allow about ten minutes for the two interactive paths below. Each starts with its own scenario. Loading a scenario replaces the previous ephemeral workspace data, so finish inspecting history before switching.

## Start the application

From the repository root use Node.js 22.19 or later and pnpm 10.26 or later. The lockfile and CI pin pnpm 10.26.0.

```sh
pnpm install --frozen-lockfile
pnpm --filter @agentcontext/web exec playwright install chromium
```

For Fastify plus Vite, initialise a local demo owner once and keep that owner's chosen credentials for organisation-level steps. Use a local synthetic password. The browser opens at the Vite loopback address on port 5173 and proxies the API to port 3001.

```sh
pnpm auth:bootstrap
pnpm dev:simulated
```

For browser-only replay, stop your own dev command and run `pnpm dev:mock`. Sign in as `olivia@example.test` for organisation administration in browser mock. On a bootstrapped simulated installation use your bootstrap owner's sign-in for that role. Ordinary seeded demo accounts use **Synthetic-demo-password-2026!** until their password is changed. The isolated Playwright server provisions Olivia as its synthetic owner.

| Sign-in | Role for the demonstration |
| --- | --- |
| `sam@example.test` | Editor in Checkout Knowledge, authors and submits a draft |
| `maya@example.test` | Owner in Checkout Knowledge, reviews and publishes |
| `daniel@example.test` | Owner in Platform Engineering Agents and Cloud Operations Agents, configures profiles and runs them |
| `alex@example.test` | Editor in Platform Engineering Agents, can select a separate private skill |
| `jordan@example.test` | Viewer in Platform Engineering Agents and Checkout Knowledge |
| `taylor@example.test` | Restricted viewer for the explicit-deny example |

In **Demo environment**, select the scenario and click **Load scenario**. Confirm the reset and sign in again. The ten options are Healthy organisation, New organisation, Restricted user, Suspended account, Temporary-password login, Cross-workspace denial, Explicit resource denial, Knowledge Assistant, Lambda Insights investigation, and Indexing failure and retry. The new-organisation scenario starts without the example workspaces. A reset retires sessions and the previous execution generation. The local bootstrap identity persists.

## Publish knowledge and ask a new agent

1. Load **Knowledge Assistant**. Sign in as Sam, select **Checkout Knowledge**, open **Collections**, then the active **Checkout Architecture** collection.
2. Import a file named `Atlas operating notes.md` with the following full contents.

   ```markdown
   # Atlas operations

   Mercury handles Atlas order processing.
   ```

3. Open **Atlas operating notes (draft)** and select **Submit current revision for review**. Sign out. As Maya, return to Checkout Knowledge → Collections, open the Atlas entry in the review queue, **Approve revision**, then **Publish revision**. Check its publication and indexing status.
4. Sign in as Daniel. Select **Platform Engineering Agents** → **Agent Catalog** → **Configure Knowledge Assistant**. Name it **Atlas knowledge assistant**. In **Knowledge bindings**, select the new Atlas **document**. Keep the compatible template tools and shared skill selections. Review the configuration and **Save profile version**.
5. Open **My Agents**, choose **Atlas knowledge assistant · active**, check **Ready to execute**, then ask **Which service handles Atlas order processing?**. Expand the execution trace. The result in simulated mode identifies Mercury and reports search and exact-citation reads.
6. Select **Inspect citation**. Check the document, revision, chunk and quotation. In **Executions**, reopen the completed run and verify the same question and result. To try a replacement, save a new document revision changing Mercury to Venus, repeat submission/approval/publication, and send the same question as a deliberate new execution. The historical citation remains pinned while eligible. [Captured Atlas answer](../screenshots/m3.14-atlas-citation.png)

**Refinery variation.** As Maya in Checkout Knowledge, use a synthetic Git connector with the `repo-checkout` repository, branch `main`. Create the Git source, sync it and finish ingestion. In Knowledge Refinery create a session from that completed job. Inspect **Source material**, record an answer to the interview, **Generate draft** and **Submit for review**. Select a target collection and slug and **Create document from reviewed draft**. It still needs document review, publication and indexing. Bind the new document as above. The integration test records “In the developer interview, the journal was selected because it preserves Atlas replay order.” Ask **Why was the journal selected?** and inspect the interview attribution and original source and interview references. [Executable Refinery journey](../../apps/api/src/m3-integration.test.ts)

## Share a Managed AWS resource and investigate it

1. As the organisation owner, load **Lambda Insights investigation**, sign in again and open **AWS connectors**. Create **M3 acceptance account** with synthetic account ID `000000000001` and `eu-west-1`. **Create synthetic connector**, then **Verify connector**.
2. Open **Regional capability probes** and **Verified inventory**. Select **Platform Engineering Agents** under **Managed workspace share**. Under **checkout · eu-west-1**, select its inventory, configuration, metrics and logs capabilities. **Review share** and **Save AWS share**. The member projection contains the selected resource.
3. Sign in as Daniel in Platform Engineering Agents. From **Agent Catalog**, choose **Configure Lambda Insights** and name it **Managed checkout investigation**. Select **M3 acceptance account · managed** and its checkout resource. Keep the required `lambda-list@2`, `lambda-config@2` and `lambda-metrics@2`. Logs are optional. To ask about a runbook, also bind `search-published@2` and an eligible document or collection. Review and save the profile.
4. In **My Agents**, select the new profile and ask **Why has checkout Lambda duration increased?**. Open **Chart data and evidence**. Inspect the resource, region, p95 units, UTC buckets and coverage. Results depend on the observation time. A duration increase or root cause requires supporting measurements. Reopen the run under **Executions**. [Captured checkout chart](../screenshots/m3.14-managed-checkout-chart.png)

**Independent variation.** Use Cloud Operations Agents in this scenario. Daniel opens **Workspace settings**, changes **Connector access mode** to Independent and saves. Under **AWS connectors** → **Independent setup**, use a synthetic allowed account, select temporary-session authentication, create and verify it. Bind its checkout resource in a new profile. Inspect the expiry on the connector. **Disconnect** withdraws access immediately for a demonstration. **Configure or renew**, **Apply configuration**, then **Verify connector** before running again. The clock-controlled integration test separately advances to the exact expiry instant and checks both historical disclosure and new admission. Organisation policy must permit Independent connectors. [Independent lifecycle test](../../apps/api/src/m3-integration.test.ts)

## Personal skills, restricted access and interruption

- **Personal selection.** In **Skills**, Daniel creates a private skill, supplies instructions and optionally requires a tool that the profile already declares. From **Agents** open the shared profile, select the exact **Personal skill** version and **Save my selection**. Repeat as Alex with a different private skill. Run the shared profile under each identity. Remove a required optional tool in a new shared version to see the affected user's readiness become unavailable. Explicitly clear or replace that user's saved selection. [Management and effective readiness tests](../../apps/api/src/management-authority.test.ts)
- **Restricted actor.** Load **Explicit resource denial** and sign in as Taylor in Platform Engineering Agents. Compare Lambda discovery with Daniel's session. Jordan's viewer role allows ordinary reads but needs an applicable execute grant to run an agent. Knowledge membership, tool authority and AWS sharing are checked independently. Use a second browser context when retaining a separate signed-in actor in simulated mode.
- **Reconnect.** While a run is active, choose **Disconnect progress**, then **Reconnect progress**. Open the same history row afterwards. Fast runs may finish before the manual click. To reproduce seven controlled interruptions, a persistent failure and manual cursor recovery, run the simulated Playwright regressions below. Cancellation is a separate **Request cancellation** action. A late request can correctly report that completion already won.
- **Revocation.** In simulated mode leave a completed answer and its expanded citation visible. In a second signed-in context, as an eligible workspace owner withdraw the initiating actor's agent execution access for that profile or revoke the consumed resource. Return focus to the first window. On confirmed access loss the inspector clears protected content and offers **Check access**. Removing a Managed share likewise removes the consumed AWS scope. Prior viewing and incurred usage remain historical facts. A safe history summary may still be visible.
- **Reset and replay.** Use **Demo environment** as organisation owner to reset the current scenario. Sign in again before inspecting new state. Browser mock shows **Browser replay** and collects no provider evidence. For charts and exact evidence from tool calls, use the Fastify journey.

## Reproduce the checks

Stop your own dev servers before starting Playwright. The standard configuration owns ports 5173 and 3001. It refuses an occupied port. The commands below execute the integrated cases without a live provider.

```sh
pnpm --filter @agentcontext/api exec vitest run src/m3-integration.test.ts src/agent-management.test.ts
pnpm --filter @agentcontext/demo-runtime exec vitest run src/execution-budget.test.ts
pnpm test:e2e:mock
pnpm test:e2e:simulated
```

The two new browser journeys attach the citation and chart PNGs to their Playwright results. Local execution, checkpoints, synthetic connector data and the event journal are process-local. Model proposals and evidence assessment use deterministic scripts and a bounded English grammar. The [acceptance report](m3.14-integration-acceptance.md) identifies the boundaries of the demonstration and the later milestone owners.
