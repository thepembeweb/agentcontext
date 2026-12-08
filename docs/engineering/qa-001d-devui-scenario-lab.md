# QA-001D DEVUI Scenario Lab integration

QA-001D extends the isolated floating **DEVUI** with **Scenarios**, **Clock**, and **Faults**. The accepted starting point is main `28a9c1a5cf727874528c2b7d321cfd663c9bed65`, which integrated the accepted QA-001C candidate `acb71421f18909b3b2f9c3d9056eb8f505bc3c61` in [PR #76](https://github.com/thepembeweb/agentcontext/pull/76).

## Control state and authorization

The floating panel and **Demo environment** page share the control hook, clock and fault fields, scenario preview, and reset dialog. The application realm owns the TanStack Query cache for the authorized catalogue and current control state. Both surfaces read and refresh the same entry. The QA read verifies the owner-authorized snapshot against the active generation in health before displaying it. It expires on the bounded protected read schedule.

The controller uses the existing `listDemoScenarios`, `loadDemoScenario`, `resetDemo`, and `changeScenarioLab` APIs. The established handlers check the current session and require organisation-owner authority, including when an account has been demoted since sign-in. A known non-owner omits the owner catalogue read and keeps Users, Workspaces and the safe Debug context. QA fixture persona roles and the preparation receipt describe seeding intent. The current account and normal workspace checks govern access.

The library renders canonical manifest metadata and the configured profile's variant annotations from the owner response. Runtime summary and Debug show the configured profile and active scenario as distinct fields. Debug projects only the current generation's approved preparation, sanitized role context, control revision, UTC time, supported fault count, active rule IDs and counts, and bounded recent control activity.

## Mutation and session coordination

Scenario commands, ordinary login, logout and password writes share the realm's mutation admission check. The check uses pending mutations in the query cache synchronously, including when both control surfaces are open. DEVUI persona handoff checks the same pending state before retiring a realm. Ordinary navigation remains available during a pending control. The accepted logout and login transition still retains ownership until its cookie writes settle.

The controller refreshes the authoritative snapshot before sending any command and compares the read with the generation and revision captured by the operator. Confirmation pins remain fixed while a dialog is open. Commands retain the canonical pin so the server can reject a race after the browser's read. Next occurrence additionally uses the revision of a trigger visible through the normal trigger API for the selected agent workspace. Owners need actual operational workspace and trigger access.

After a write settles the controller refreshes the shared snapshot. A receipt becomes visible as an acknowledgement only when its generation and revision match current state. A stale pin requires deliberate review and retry. A transport failure leaves the outcome uncertain until the state or session can be observed again. A lost replacement acknowledgement uses QA health and the normal session observation path to retire a superseded realm. Mutations are never automatically replayed.

Load and reset use the accepted atomic operational replacement. The old realm is disposed, its reads and query cache are retired, and the replacement session is observed through normal authentication. Existing isolated persistent identities and applicable organisation policies survive. If preparation fails before publication, the active state and preparation receipt remain in force. Base profile preparation runs again when the canonical base scenario is loaded.

## Runtime behavior

Operational time is displayed in UTC. Advance increments and custom minutes use the canonical one-day bound. The command can admit scheduled synthetic work. Workers determine the resulting execution, task, notification, Scout and trace evidence. Authentication and elapsed execution continue to use the observed host clock.

Fault controls use the runtime's supported IDs and the canonical finite or persistent rules. The current snapshot records consumption and activity. Restoring defaults reapplies the scenario's defaults. Clearing a fault lets an operator start fresh through the affected feature and preserves earlier evidence.

Mock keeps the operational generation in the page and labels Simulated-only journey limits. Simulated uses Fastify sessions and CSRF, shares one generation across browser contexts and runs the supported native synthetic graph. Both use the existing QA namespace and activation checks. The live build excludes DEVUI, its shared Scenario Lab controls and simulation infrastructure.

## Regression evidence

The [browser cases](../../apps/web/tests/qa-scenario-control.spec.ts) exercise confirmation and cancellation, shared pending state, clock increments, bounded custom input, authoritative faults, stale pins, acknowledgement loss and realm retirement. The native Simulated journeys inspect Scout observations and metrics tool trace evidence before and after recovery. The [QA runtime regressions](../../apps/api/src/qa-runtime.test.ts) include every canonical write with non-owner sessions and check the accepted preparation and replacement paths. The existing DEVUI and Scenario Lab suites cover persona handoffs, protected reads and ordinary startup exclusion.

The focused local API run passed 37 QA runtime, 21 namespace, 12 Scenario Lab and 11 execution mutation session tests. The demo runtime passed 401 tests and the application authentication suite passed seven. Both QA startup commands passed with separate disposable homes. The live production build passed its bundle checks, and an emitted-file scan found no DEVUI, Scenario Lab or synthetic login markers.

See the draft PR for the final candidate SHA, browser counts and applicable hosted validation. The [operator guide](../../qa-tests/seed-operator-guide.md#use-scenario-lab-from-devui) lists exact UI labels and the separate CLI profile reset procedure. QA-001E owns the interactive case catalogue, result tracking and sanitized test-run export.
