# Manual QA

Use the [QA seed operator guide](seed-operator-guide.md) for consistent profile and persona preparation. Each manual case still specifies its required starting state. If it exercises initial configuration, load the named canonical scenario or use the standard runtime before starting.

Start with [Mock](environments/mock.md) for a browser-only check or [Simulated](environments/simulated.md) for a shared local server and native synthetic execution. Use [Durable local](environments/durable-local.md) for the separate repository and integration compositions.

In isolated Mock or Simulated QA, open **DEVUI → QA** for the searchable catalogues, guided cases and journeys, manual outcomes and a local Markdown report. [Interactive runner guide](runner-guide.md)

1. Use disposable synthetic data. Pick a test in the [test matrix](TEST-MATRIX.md) or follow the [journey matrix](../user-journeys/JOURNEY-MATRIX.md).
2. Open the environment guide and load the scenario in the case metadata before signing in as the named [persona](fixtures/personas.md). Use the top-bar **Workspace** selector when a case names a workspace. On supported isolated QA profiles, [DEVUI](seed-operator-guide.md#switch-qa-personas) can make actor handoffs on the same page. Use normal sign-out and sign-in when testing authentication or when a fixture’s credentials have changed. The bold navigation names in the cases refer to the main navigation unless a parent panel is specified. In isolated QA, an organisation owner can use [DEVUI Scenarios, Clock, and Faults](seed-operator-guide.md#use-scenario-lab-from-devui) for the equivalent Demo environment steps. Follow the case's named fixture and use normal sign-in after replacement.
3. Work in order and record actual observations and safe evidence using the [execution report](templates/execution-report.md). Stop a stage when a prerequisite is unavailable and record **Blocked** with the missing prerequisite.
4. On a mismatch, preserve the sanitized observations before cleanup and copy the [defect report](templates/defect-report.md). See [Run evidence](runs/README.md) and [known issues](KNOWN-ISSUES.md).
5. Reset the isolated scenario after the case or after the last dependent case in a journey. For tests that modify durable identity, use a fresh isolated bootstrap path for the next run.

P0 covers critical paths and authority boundaries. P1 covers supported lifecycle, alternatives and recovery. P2 covers extended regression. **Executable** and **Partial** in the matrices describe documented capability. The execution result begins at **Not run**. Run each case only in one of its stated modes.

- [Implementation inventory](CAPABILITY-INVENTORY.md)
- [Workspace fixtures](fixtures/workspaces.md), [connectors](fixtures/connectors.md), and [sample data and future profiles](fixtures/sample-data.md)
- [QA-001 engineering specification](../specs/engineering/qa-001-developer-testing-experience.md)
- [QA-001 integrated acceptance record](../docs/engineering/qa-001-integrated-acceptance.md)
