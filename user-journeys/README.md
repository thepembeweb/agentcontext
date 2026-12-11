# User journeys

Choose a journey from the [journey matrix](JOURNEY-MATRIX.md). Each journey names the starting fixture, actor, expected outcome and linked manual tests. For an initial run, start with the matrix's recommended sequence and keep a single operational generation across related stages. Use Mock for a single-page authoring or permissions walkthrough and Simulated for native, cross-session or scheduled workflows.

The **DEVUI → QA → Journeys** view presents the stages and records manual outcomes. Follow the documented actor handoff through DEVUI or normal sign-in. [Interactive runner guide](../qa-tests/runner-guide.md)

Use real application sessions for every actor. When a journey allows a DEVUI handoff, choose the next [persona](../qa-tests/fixtures/personas.md) in **DEVUI → Users** to retain the structured QA session on the same page. Use **Sign out** and the normal sign-in screen for authentication checks and handoffs that require them. Separate browser profiles in Simulated can act against the same API, with separate local QA results. Mock state is scoped to the original page. Capture evidence and finish dependent stages before resetting. See the [manual QA run guide](../qa-tests/README.md) and the [integrated acceptance record](../docs/engineering/qa-001-integrated-acceptance.md).

For Atlassian management, follow the [deterministic Atlassian enrollment and recovery journey](workspace-owner/atlassian-management.md). Browser and protected HTTP evidence have different coverage.

A partially executable journey identifies a supported stage and a blocked or deferred stage. Record observed results through the [execution report](../qa-tests/templates/execution-report.md). Keep actor switches, operational generation and request/approval identifiers in the report where relevant.
