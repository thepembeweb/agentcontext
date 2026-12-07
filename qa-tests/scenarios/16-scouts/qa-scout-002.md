# QA-SCOUT-002 — Configure one authorized Scout monitoring schedule

## Metadata

- Test ID: QA-SCOUT-002
- Feature: Scouts
- Priority: P1
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER and P-ORG-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda Insights investigation (`lambda-investigation`)
- Required fixture: Lambda Scout profile and named background consent for the checkout metric; see QA-TRG-001 for the consent controls
- Estimated manual effort: 13 minutes
- Related specification: [Scouts specification](../../../specs/04-agent-framework.md)
- Related automated tests: [scouts.spec.ts](../../../apps/web/tests/scouts.spec.ts)

## Objective

Configure a one-time sample and an explicit monitored threshold.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Consent profile Lambda Scout (`agent-lambda-scout`), executing principal `user-daniel`, exact checkout metrics capability, threshold `0` ms.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **AWS connectors** → **Synthetic checkout AWS** → **Connector access and background consent** → **Grant Lambda background consent**. Choose Lambda Scout under **Background profile**, enter Daniel's principal ID, revision `0`, exact checkout metrics and a future UTC expiry; choose **Grant exact background consent**. | A current named background grant binds the exact profile, resource and capability. |
| 2 | Open **Scouts**. Choose the **Scout background binding**, **Monitoring interval** `once`, and an operational **Due at (UTC)** a few minutes in the future, then **Create schedule**. | The schedule appears for the selected scope. |
| 3 | Set **Threshold (Milliseconds)** to `0` and choose **Save monitoring rule**. | **Monitoring state** reflects the assigned threshold after saving. |

## Negative verification

Without a current bound grant the schedule cannot admit the target. Pause via the schedule controls if offered before cleanup.

## Evidence to capture

Capture exact binding and rule version.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

QA-SCOUT-001 uses the seeded schedule to test anomaly generation; no actual external background execution.

## Execution status

Not run.
