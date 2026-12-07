# QA-EXEC-004 — Recover a run after durable API process loss

## Metadata

- Test ID: QA-EXEC-004
- Feature: Agent execution
- Priority: P1
- Runtime: [Durable local](../../environments/durable-local.md), API-only
- Implementation status: Executable
- Persona: Isolated integration identities ([login and roles](../../fixtures/personas.md))
- Workspace: Generated integration workspace ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Durable execution restart fixture
- Required fixture: Disposable local MongoDB described in the [durable guide](../../environments/durable-local.md)
- Estimated manual effort: 18 minutes
- Related specification: [Agent execution specification](../../../specs/13-agent-runtime-execution-infrastructure.md)
- Related automated tests: [restart.execution.integration.ts](../../../apps/api/test/restart.execution.integration.ts)

## Objective

Check execution checkpoints, ownership and restart behavior through the maintained integration composition.

## Preconditions

Use the disposable integration environment and fixture in Metadata before running the suite.

## Test data

Use the suite's generated run and lease fixtures.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Start the local MongoDB replica set and select its test namespace as documented in the durable guide. | The disposable database accepts transactions. |
| 2 | Run `pnpm test:execution:mongodb` and check the restart integration result. | The targeted suite checks recovery of committed steps and authority after process/client replacement. |
| 3 | Record the suite status, candidate SHA and any specific failed restart assertion. | Recovery evidence is linked to this isolated durable test run. |

## Negative verification

Check the targeted suite includes protection against returning revoked evidence after recovery.

## Evidence to capture

Capture sanitized suite output and failing assertion if any.

## Cleanup

Stop the disposable database using the linked local runbook after other dependent durable cases finish.

## Known limitations

Restarting `pnpm dev:simulated` loses operational state. This case exercises the durable integration slice.

## Execution status

Not run.
