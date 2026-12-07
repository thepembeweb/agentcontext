# QA-ART-002 — Public artifact sharing capability limit

## Metadata

- Test ID: QA-ART-002
- Feature: Artifacts
- Priority: P2
- Runtime: Unavailable
- Implementation status: Planned
- Persona: Unavailable in QA ([login and roles](../../fixtures/personas.md))
- Workspace: Unavailable in QA ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Unavailable
- Required fixture: Approved public sharing feature
- Estimated manual effort: Unavailable
- Related specification: [Artifacts specification](../../../specs/04-agent-framework.md)
- Related automated tests: [artifacts.spec.ts](../../../apps/web/tests/artifacts.spec.ts)

## Objective

Track the public sharing boundary following a supported private artifact export.

## Preconditions

This case is outside the supported manual runtime. See Known limitations.

## Test data

Use [QA-ART-001](qa-art-001.md) for private UI view and export.

## Steps and expected results

No manual steps are available at the current baseline. Record the applicable limitation in the run report.

## Negative verification

A local exported file does not establish public share-link behavior.

## Evidence to capture

Record the exact supported export action if relevant.

## Cleanup

No application state changes.

## Known limitations

Public/password-protected shares, custom domains and advanced artifact sharing are deferred.

## Execution status

Not run.
