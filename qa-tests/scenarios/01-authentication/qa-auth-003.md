# QA-AUTH-003 — Expire an untouched browser session at its real-time lifetime

## Metadata

- Test ID: QA-AUTH-003
- Feature: Authentication
- Priority: P2
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Dedicated simulated server and browser profile for an unattended run
- Estimated manual effort: 5 active minutes plus 8 hours
- Related specification: [Authentication specification](../../../docs/milestone-1-iam.md)
- Related automated tests: [authentication.ts](../../../packages/application/src/authentication.ts) (lifetime implementation), [session regression](../../../apps/api/test/restart.iam.integration.ts)

## Objective

Observe the natural session lifetime without changing system time or injecting a session.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Record real UTC sign-in time; use a fresh Daniel session.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Sign in, select Platform and open **Agents**. Record the UTC time and leave the same instance running. | The workspace is accessible while the session is fresh. |
| 2 | After more than eight real hours, reload that web URL in the same profile. | **Welcome back** is shown. Protected content requires sign-in. |
| 3 | Sign back in with the same credential. | A new session works and the server's unchanged operational fixture remains available. |

## Negative verification

Avoid restart, reset or explicit revocation during the wait. These also invalidate sessions and would make this case inconclusive.

## Evidence to capture

Record sign-in/reload time, unchanged server identity and final screen.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The Scenario Lab operational clock does not age the authentication clock.

## Execution status

Not run.
