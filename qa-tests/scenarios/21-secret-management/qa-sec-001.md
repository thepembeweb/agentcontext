# QA-SEC-001 — Withdraw and replace a synthetic Independent GitHub credential

## Metadata

- Test ID: QA-SEC-001
- Feature: Secret management
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-KNOWLEDGE-OWNER → P-VIEWER ([login and roles](../../fixtures/personas.md))
- Workspace: Checkout Knowledge ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Healthy organisation (`healthy`)
- Required fixture: Independent Checkout; use the synthetic token button only
- Estimated manual effort: 15 minutes
- Related specification: [Secret management specification](../../../specs/16-mongodb-secret-provider.md)
- Related automated tests: [github-management.spec.ts](../../../apps/web/tests/github-management.spec.ts)

## Objective

Verify credential custody UI does not expose credential material and that replacement requires explicit new scope.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use fixture repo `fixture-org/runbooks`. Pick an expiry one hour in the future (local time) for both setup and later replacement.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open Checkout → **Workspace settings** → **Independent GitHub connector**. Fill **Credential expiration (local time)** and select **Create GitHub setup**, then **Submit synthetic token**. | Only a synthetic fixture is accepted; ordinary management shows status without a credential value or raw token input. |
| 2 | Use **Discover repositories**, select runbooks, **Save repository selection** → **Verify selected repositories** → **Enroll workspace** → **Activate GitHub connector**. | The setup reports **Active · 1 selected** and the named target is enrolled. |
| 3 | Select **Withdraw connector access** and accept, then **Schedule credential cleanup**. Set **Replacement credential expiration (local time)**, choose **Replace credential** and confirm. | The original becomes disabled; the replacement identifies its predecessor and requires fresh synthetic verification and enrollment. |
| 4 | Repeat fixture token, discovery, selection, verification, enrollment and activation for the replacement. As Jordan open Checkout and inspect available management controls. | New connector has its own ID and active scope. A viewer cannot perform credential management; predecessor remains withdrawn. |

## Negative verification

If running the expiry variant, choose a short valid future expiry and wait against the current scenario's clock, then reload status. Verify expired credentials cannot make a fresh eligible binding. Never include tokens or raw secret payloads in evidence.

## Evidence to capture

Capture safe setup IDs, credential status/expiry labels, predecessor ID and authorized/denied outcome.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Protected custody, service compatibility and deployment proof are distinct integration or live gates.

## Execution status

Not run.
