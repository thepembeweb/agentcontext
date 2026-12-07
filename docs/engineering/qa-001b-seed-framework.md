# QA-001B seed framework and personas

The implementation extends the existing Fastify and MSW compositions at the QA-001A merge `4de15edf5a7d0cecb77efc9f3e7d00d8b8f3cb49`. The [operator guide](../../qa-tests/seed-operator-guide.md) covers command usage. The accepted [manual inventory](../../qa-tests/TEST-MATRIX.md) and [user journeys](../../user-journeys/JOURNEY-MATRIX.md) retain their case IDs and **Not run** statuses.

## Configuration, persistence and replacement

The CLI and runtime independently validate `AGENTCONTEXT_QA_MODE=true` and the OS account's `~/.agentcontext-qa/fixture.json`. The fixed namespace uses a versioned ownership marker, the ordinary Scrypt bootstrap writer and a separate `identity.json`. The QA commands provide explicit activation. The Simulated entry binds loopback only. Mock runs a local Vite server with no fallback API proxy. QA rejects production mode, alternate bootstrap paths, database and external provider configuration. Controlled runtime entry points reject QA activation. The app uses the synthetic services already wired into the demo composition.

First seed writes a private staged directory and publishes it as one rename. Repeated seed validates the profile and identity bytes without replacing them. A confirmed offline reset takes the namespace lock, requires the marker and an unlocked identity, then atomically replaces just the profile marker. The already isolated identity and owner policies survive. QA preserves persisted normal authentication changes and can fail startup if those changes make required fixtures or connector policy unavailable. A read-only dry run and inspection expose fixture expectations, profile capabilities and lock presence. They omit hashes, tokens and raw provider state. The [operator guide](../../qa-tests/seed-operator-guide.md#troubleshooting) covers Windows ACL inheritance and interrupted locks.

At startup and on owner-authorized Scenario Lab replacement, the existing generation builder applies QA personas and fixture steps before publication. A failed candidate preserves the active generation. Successful replacement uses the existing session invalidation, worker cancellation and late-result fencing. The observed host clock remains authoritative for login and elapsed execution. Fixed operational clocks and generation-local IDs make published fixtures repeatable. Mock loses all state on page reload. Simulated keeps only the data supported by the existing file identity repository. Operational changes, schedules, notifications, provider fixture state and sessions last for the generation.

## Profiles and variants

Profiles reference the existing 16 Scenario Lab manifests. A listed variant occupies its own generation. Where a recipe creates an approval, execution, source, or schedule, use the ordinary interface so the actual application service generates the evidence.

| Profile | Base scenario | Runtime | Prepared features and follow-up |
|---|---|---|---|
| blank | `new-organisation` | Both | QA Owner and zero workspaces or active connectors. Use first-user and first-workspace flows. Persisted identity changes survive reset. |
| minimal | `healthy` | Both | Standard workspaces and roles, two empty workspaces and a signed-in no-membership case. |
| full | `knowledge-assistant` | Both | All 14 accounts, ten workspaces, Managed AWS and GitHub scopes, Independent GitHub, reviewed knowledge, pending review and retrieval evaluation. Repository Investigator is published in Simulated. Use Lambda, Jira, Scout and task variants for native results. |
| security | `explicit-resource-denial` | Both | Exact allow/deny and positive controls, inactive lifecycle cases and workspace membership isolation. Use a feature recipe to generate historical evidence before withdrawal. |
| aws | `lambda-investigation` | Both | Exact regional Lambda fixture, Managed Platform scope, Independent role, reviewed runbook and unshared Cloud workspace. Scout and metrics outage variants run in Simulated. |
| github | `healthy` | Both | Activated fixture App, Independent checkout PAT and exact repository selection 60/61. Simulated includes a published Repository Investigator. A synchronized Managed runbooks source awaits ingestion. Prepare a predecessor/replacement in the existing lifecycle. |
| knowledge | `knowledge-assistant` | Both | Documentation, synchronized Git, Refinery, pending publication review and known evaluated checkout query. Use stale and degraded variants or prepare additional Confluence and Jira sources. |
| approvals | `jira-follow-up` | Simulated | Governed Jira connector and independent reviewer Sarah. Request a pending approval with Checkout follow-up, then approve or deny. Maya's accepted reviewer membership remains available. |
| tasks | `lambda-task-conversation` | Simulated | Fixed operational time, scoped Lambda consent and a reviewed, inactive weekday task draft with conditional inbox delivery. Activate and advance time to generate delivery and reports. Use the Scout variant for an active prepared schedule. |
| failures | `indexing-failure` | Both | Indexing fault and retry. Run retrieval degradation or Simulated connector and model fault variants in separate generations. |

The [persona inventory](../../qa-tests/fixtures/personas.md) lists the nine reused and five additional accounts and functional aliases. Organisation ownership and workspace roles remain independent. James uses a viewer role plus exact Lambda execution permission. Thomas's exact deny overrides his editor role and exact allow. Priya owns only Repository Intelligence fixtures. Emma has no workspace membership. The QA owner has explicit Platform editor membership in the tasks draft and Scout schedule generations to set up Managed connector consent. Sarah's Jira policy requires Platform ownership, so it permits other eligible approvals in that workspace. It confers no authority in another workspace.

## Full-profile feature readiness

| Readiness | QA capability categories |
|---|---|
| Ready immediately | Authentication, User management, Workspaces, Permissions, Connectors (synthetic Managed AWS/GitHub and Independent GitHub), Knowledge Workspace, Knowledge Refinery, Retrieval, Agent Builder, Governance, Scenario Lab |
| Prepare using existing UI | Resource Groups, Agent execution, Skills, Agent evaluations, Artifacts |
| Use a separate Simulated variant | Human approvals, Scouts, Triggers, Tasks, Notifications |
| API-only / live-gated | Secret management protected worker and custody procedures remain separate API/CLI coverage. Actual provider and deployment acceptance is live-gated for the affected connector, retrieval and background surfaces. |
| Unavailable in this composition | Unified durable QA startup, production provider dispatch, live external notification delivery, public artifact sharing and Playground Workspaces. |

Known gaps include case-specific resource withdrawal evidence, GitHub replacement, authoring a skill, and the task notifications and artifacts that tests must generate. Pending publication review is prepared through the canonical publication service. Jira writes remain gated by a real approval in the synthetic graph. The [capability inventory](../../qa-tests/CAPABILITY-INVENTORY.md) covers the individual surfaces.

## QA-001C handoff

- Use the existing health response's optional `qa` object to detect a prepared QA runtime. It returns fixture version and profile ID. Ordinary runtime health omits the field.
- The existing owner-authorized `GET /api/v1/demo/scenarios` returns optional `qa` metadata typed by `QaFixtureStatus`. It includes scenario, mode, default owner ID, normal-password strategy, safe persona definitions, expected memberships, state categories and variant modes. The browser-safe profile registry also supports tooling and inspection.
- Treat the manifest as fixture intent. Actual email, status, role, permissions and membership come from the normal current-session and workspace APIs. A non-owner cannot query Scenario Lab. If later switching needs catalog refresh from a non-owner session, review a narrowly scoped development interface in QA-001C.
- Use normal sign-in/logout. Replace the old session and its CSRF context, cancel old authenticated requests, clear per-user caches, reload current workspace permissions and navigate only to an authorized workspace. Keep the normal password-change and suspended-account behavior.

## Validation

`pnpm qa:validate` checks the 10 profiles, 14 personas, 10 workspace references, 16 canonical Scenario Lab manifests, 49 test IDs and 29 journey IDs. The API regressions exercise namespace isolation, generation replacement, real IAM and authentication, profile preparation and blocked external fetch. The current [ENG-001 policy](eng-001-ci-performance-optimization.md) requires full-suite exact-candidate evidence. Changes outside the planner's scope, including root QA documentation, take the conservative full fallback. This package uses the existing workflows.
