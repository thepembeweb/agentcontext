# User journeys

Choose a journey from the [journey matrix](JOURNEY-MATRIX.md). Each journey names the starting fixture, actor, expected outcome and linked manual tests. For an initial run, start with the matrix's recommended sequence and keep a single operational generation across related stages. Use Mock for a single-page authoring or permissions walkthrough and Simulated for native, cross-session or scheduled workflows.

The **DEVUI → QA → Journeys** view presents the stages and records manual outcomes. Follow the documented actor handoff through DEVUI or normal sign-in. [Interactive runner guide](../qa-tests/runner-guide.md)

Use the real application sign-in for every actor. Open the current display-name menu and choose **Sign out**, then use the next [persona](../qa-tests/fixtures/personas.md). In Simulated, separate browser profiles can act against the same API when a pending run must stay open. Mock state is scoped to the original page. Reset only after capturing evidence and finishing the dependent stages. See the [manual QA run guide](../qa-tests/README.md).

A partially executable journey identifies a supported stage and a blocked or deferred stage. Record observed results through the [execution report](../qa-tests/templates/execution-report.md). Keep actor switches, operational generation and request/approval identifiers in the report where relevant.
