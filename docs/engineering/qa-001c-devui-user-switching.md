# QA-001C DEVUI and quick user switching

QA-001C builds on the accepted QA-001B merge `f26ea39dc2d66bd2d99a8502ace4963b7b589620` and candidate `764293219eeb716230cc5d139a29e13f38d7fc30`. See the [QA operator guide](../../qa-tests/seed-operator-guide.md#switch-qa-personas).

## Activation and fixture context

The QA CLI validates the environment, acquires the isolated namespace lease, and launches the approved loopback Vite composition. It injects a development flag and the existing intentionally public synthetic demo password into that composition. The Vite defaults omit activation and the password. A compile-time development condition gates the lazy DEVUI import. The browser also requires QA metadata from health, the matching runtime mode, and a successful read of the current generation’s fixture context. The production bundle check rejects DEVUI modules in emitted chunks.

The canonical read-only `GET /api/v1/demo/qa-context` projects the accepted QA-001B fixture status from the current generation. It includes the recognized persona IDs, expected display labels and roles, active aliases, expected credential lifecycle, default owner ID, and the preparation receipt. It requires a valid normal session. QA Simulated registers the route behind its isolated startup. The shared transport also fails closed without QA fixture dependencies. The route carries no identity-directory records, secrets, binding IDs, control activity, fault controls, or synthetic provider output.

An organisation member without workspace access can read this projection. Scenario Lab listing and mutations still require existing organisation-owner authorization. The active context is checked against health and refreshed while signed in, on focus, and when opening the panel. Generation replacement revokes the old session and drops the mounted realm and its context. The panel shows an unavailable state if an admitted context cannot be refreshed. Applied or skipped preparation describes generation creation. Current user and workspace APIs report actual authority independently of the fixture.

## Session replacement

The existing application owns the API client and Query Client for a single realm. Clicking a persona synchronously fences further transitions, clears the route and deep link, disposes the client, cancels and clears the old query cache, and unmounts the protected tree. The coordinator survives only for the duration of the transition. It checks the source session and the selected fixture against fresh metadata, calls ordinary logout with that session’s CSRF handling, and reconciles the browser session with the normal current-user endpoint. It checks the generation again from the signed-out state before one normal password login attempt.

The coordinator confirms the target’s actual account ID and generation and then opens a new realm. The new realm observes its own session marker and fetches authorized workspaces. The existing workspace selector and DEVUI share the same selection handler. Overview is the landing page after a handoff. Unavailable workspaces and private state from the old realm are discarded. An account without workspaces remains signed in with an empty selector.

A failed or uncertain logout stops the automatic login. If a login response is uncertain, the normal current-user API determines whether it took effect. A different account or generation is rejected and cleaned up through normal logout. If the session cannot be reconciled, a recovery screen keeps protected content unmounted and lets the operator retry normal sign-out. An unsuccessful fixture login returns to the standard sign-in screen. Temporary-password fixtures and suspended fixtures are exercised through normal sign-in. A normal target that has since acquired a password-change requirement still reaches the existing password-change screen.

The coordinator uses only recognized fixture email addresses confirmed against current metadata. Custom passwords remain with normal sign-in. The public fixture password is convenient in the isolated synthetic environment. Browser Mock has no independent production security boundary. Browser profiles should be separate when running ordinary and QA environments on the same host, since cookies can span ports.

## Mock and Simulated

Mock uses same-page MSW authentication and browser-local operational state. A page reload creates another browser-local generation. Simulated uses Fastify cookies and CSRF handling, the QA-bound identity store, and one operational generation shared by browser contexts. A successful persona handoff preserves that operational generation in both modes. In-flight responses from retired clients cannot populate the new realm. A server mutation committed before logout can remain part of the shared generation.

## Regression coverage and QA-001D handoff

The browser regressions use the real QA startup entry point with disposable test homes. They exercise panel controls, session and workspace authority, a same-generation Agent Workspace handoff with audit attribution, generation replacement, ordinary startup exclusion, and failed switches. The API regressions check the same fixture projection for both modes, owner-only Scenario Lab authorization, and old-session revocation. The contracts include generated OpenAPI for the fixture read and health generation.

QA-001D can reuse the runtime and receipt display. Scenario loads, resets, operational clock, and fault mutations continue through the existing authorized Scenario Lab during QA-001C. Interactive journey tracking remains scheduled for QA-001E.
