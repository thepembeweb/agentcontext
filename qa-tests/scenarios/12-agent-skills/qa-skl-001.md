# QA-SKL-001 — Author, validate and retain private skill versions

## Metadata

- Test ID: QA-SKL-001
- Feature: Skills
- Priority: P0
- Runtime: [Mock](../../environments/mock.md), [Simulated](../../environments/simulated.md)
- Implementation status: Executable
- Persona: P-AGENT-OWNER ([login and roles](../../fixtures/personas.md))
- Workspace: Platform Engineering Agents ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Knowledge Assistant (`knowledge-assistant`)
- Required fixture: Published QA Checkout Assistant from [QA-AB-001](../10-agent-builder/qa-ab-001.md)
- Estimated manual effort: 15 minutes
- Related specification: [Skills specification](../../../specs/04-agent-framework.md)
- Related automated tests: [skill-authoring.spec.ts](../../../apps/web/tests/skill-authoring.spec.ts)

## Objective

Turn a supported procedure into a validated skill and retain immutable versions.

## Preconditions

Start the specified runtime and complete the fixture preparation in Metadata. Use the top-bar **Workspace** selector for each actor when the steps name a workspace.

## Test data

`Checkout evidence review`; procedure `Answer checkout questions using published runbooks. Include citations. Explain missing or conflicting evidence.`

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Open **Skills** → **Create skill with AI**. Select the QA assistant under **Target agent**, then **Start authoring**. Enter **Task and procedure** and **Submit answer**. | The assistant captures the task and any required clarification. Complete any visible required answer before proceeding. |
| 2 | Choose **Confirm captured requirements** → **Generate skill draft**. Review **Required capabilities and contracts**, set **Skill name**, **Save draft edits**, then **Validate draft**. | Only available target capability is accepted and the valid draft can be published. |
| 3 | Choose **Publish private version**, then **Use this skill with my agent** → **Test selected skill**. Enter the QA-AB-001 question and use **Run test**. | Version 1 is published and the selected skill is included in the test. |
| 4 | Choose **Finish session**, locate version 1 and choose **Revise with AI**. Select the same target, start authoring, append `Flag uncertain conclusions.` to **Proposed instructions**, save, validate and publish. | Version 2 appears separately from version 1. |

## Negative verification

Try a capability absent from the target (for example, requiring Lambda logs on a knowledge target). Record the unsupported or unbound capability result instead of publishing it.

## Evidence to capture

Capture skill/version and selected test execution IDs.

## Cleanup

If a linked case depends on this data, complete it in the current generation first. Otherwise return to the organisation owner and reset the isolated scenario using the [environment instructions](../../environments/simulated.md#load-reset-and-switch-users).

## Known limitations

The private assisted lifecycle has current support. Enterprise approvals/marketplace are further work. No live AI service is needed.

## Execution status

Not run.
