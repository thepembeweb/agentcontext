# QA-ART-001 — Capture native report versions and download authorized evidence

## Metadata

- Test ID: QA-ART-001
- Feature: Artifacts
- Priority: P0
- Runtime: [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Lambda Insights investigation (`lambda-investigation`)
- Required fixture: One authorized completed native Lambda run from [QA-EXEC-001](../11-agent-execution/qa-exec-001.md)
- Estimated manual effort: 10 minutes
- Related specification: [Artifacts specification](../../../specs/04-agent-framework.md)
- Related automated tests: [artifacts.spec.ts](../../../apps/web/tests/artifacts.spec.ts)

## Objective

Capture an immutable report, inspect chart evidence and test current-authority access.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

Use the completed checkout Lambda investigation and its generated report ID.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open the completed result and select **Capture artifact**. | The application acknowledges one immutable capture for that source. |
| 2 | Open **Artifacts**, select the Lambda investigation row, choose version `1` under **Artifact version**, and inspect **Immutable snapshot**. | The snapshot includes the source question and supported report/chart evidence. |
| 3 | Select an available **Export format** and choose **Export version 1**. | A local export of the selected immutable version is produced. |
| 4 | Switch to Cloud Operations Agents or, for a revocation exercise, withdraw the test connector share as its owner and reopen the snapshot. | Cross-workspace or withdrawn protected content is unavailable. |

## Negative verification

Keep the source run ID and artifact ID distinct. No public share link should be offered by this fixture.

## Evidence to capture

Capture artifact version and source run IDs and export format. Remove local exports after recording sanitized evidence.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

Public sharing, password protection and custom-domain hosting are planned. Format support follows the current export picker.

## Execution status

Not run.
