# QA-001E interactive QA runner

The implementation starts at main `1bf3de959303a2976ee29d427fd2b38851996fa2`, the merge of the accepted QA-001D candidate `d9df534cb2fc722d6002264ae2082d1e227307dc`. [QA-001D acceptance record](https://github.com/thepembeweb/agentcontext/pull/77)

## Catalogue and execution

The QA startup command supplies a development-only Vite module from the [test matrix](../../qa-tests/TEST-MATRIX.md), the [journey matrix](../../user-journeys/JOURNEY-MATRIX.md) and their linked documents. The matrices define the stable IDs and searchable metadata. The projector checks uniqueness, required sections, canonical scenario IDs, supported runtimes, case document metadata, ordered steps and linked case paths. `pnpm qa:validate` uses the same projector and checks fixture references. The projected catalogue currently has 49 cases and 29 journeys. A SHA-256 digest identifies the ordered projection and is independent of checkout line endings.

DEVUI keeps the accepted health, fixture readiness and authentication boundaries. The existing authenticated QA fixture response includes the observed synthetic actor ID and current control revision. Non-owners can see their QA provenance without access to the owner Scenario Lab snapshot or mutations. Saving or exporting rechecks workspace access through the normal API and refreshes the fixture read. A change in actor, workspace, generation or revision invalidates an outcome form. The runner uses the existing Users, Workspaces and Scenarios tabs for setup.

Case outcomes apply to the selected case. The action and expected result are shown one step at a time. Journey outcomes apply to individual stages. Completion requires explicit stage passes in order and a final-state check. Stages for a single-scenario journey must pass in the same generation. Journeys with documented multiple scenarios rely on the operator to confirm the intended stage or variant. Partial journeys show progress with the remaining limitations. Case passes have no effect on journey completion.

The runner checks catalogue mode, recognized persona, known fixture workspace and active scenario. Documented setup such as seeding data, changing credentials, setting grants, switching actors within a stage or checking an expected denial remains manual. The case scenario denotes the documented fixture requirement. If a workflow ends under a different scenario, record its supported stages via the journey where available, restore an appropriate context for the result, or use the standalone report template when that transition prevents an in-panel pass.

## Local state and evidence

The page holds one session in memory, scoped to the verified synthetic organisation, mode, profile, fixture version and admitted actor. The app stores QA case and stage IDs, bounded attempts, allowlisted fixture provenance and actor-private observations. The current runner view contains only the present actor's free text. Successful DEVUI handoffs transfer the QA cursor and structured progress to the verified destination. Application navigation, selections, query caches, credentials and CSRF remain in the normal session realm.

Closing DEVUI, navigating and signing in again as the same recognized actor on the same page retain the run. Ordinary sign-in as a different actor cannot reopen it. An unrelated actor starting a new run replaces the page's previous run. Sign-in after a confirmed or ambiguous fixture replacement can recover the same run for the admitted actor and profile. Earlier attempts retain their generation and revision. Reload, closing the page or an environment restart clears the session. Draft outcome text is transient and must be re-entered after leaving the runner.

The file download uses an allowlisted Markdown formatter. Observations redact recognized credential formats, take at most 800 characters and render as inert text in Markdown. Defect references accept issue numbers and tracker keys. The report includes the exporting actor's notes, the other participants' structured outcomes and an indication that their notes are private. Application build identity is shown as unavailable because QA startup does not provide it. Review synthetic observations before sharing since pattern redaction cannot recognize every confidential value.

## Verification map

| Criteria | Implementation and tests |
|---|---|
| AC-01 and AC-04 | Shared catalogue projection and fixture validator, runtime and prerequisite unit checks, browser catalogue discovery and unsupported case |
| AC-02 and AC-05 | Guided case steps, explicit outcomes, correction and rerun history, deterministic summary and browser outcome filtering |
| AC-03, AC-06 and AC-07 | Ordered journey stages, fresh actor and workspace reads, restricted workspace observations and actor-private notes across a real handoff |
| AC-08 and AC-09 | Revision and generation provenance, current context verification, confirmation and ambiguous replacement regressions |
| AC-10 and AC-11 | Allowlisted report formatter, malicious Markdown and credential tests, downloaded report assertions |
| AC-12 | Vite's existing DEVUI exclusion guard, emitted asset inspection, ordinary-startup browser regressions |
| AC-13 | Existing DEVUI, Scenario Lab, QA lifecycle and native Scout and metrics regression suites |
| AC-14 and AC-15 | Exact candidate, worktree, hosted job and evidence status are recorded on the draft PR |

Durable-local, live-gated and planned entries retain their documented boundaries. Existing production, provider compatibility, M6.12 and M7 gates remain governed by the roadmap. [Roadmap](../../specs/14-implementation-package-roadmap.md)

## QA-001E-R01 source review remediation

The reviewed candidate was `18c333a688e3ba75246d6dfcae8bd9ed24f1f61e` on the accepted main base `1bf3de959303a2976ee29d427fd2b38851996fa2`. [Draft PR #78](https://github.com/thepembeweb/agentcontext/pull/78)

**QA-001E-001** came from using the latest record's append order to check journey execution order. On the reviewed implementation, appending a note correction to a passing first stage left both stages marked pass and made the journey incomplete.

Each initial execution and genuine rerun takes its own execution order from the run's monotonic recording counter. A correction appends a new record with the corrected execution's order and original provenance. The latest record supplies the effective outcome. The stage prerequisites, Results view and export use the same ordered-pass check. An earlier rerun invalidates downstream completion until those stages are rerun in order. Single-scenario journeys still require one fixture generation. Partial and unsupported journeys remain ineligible for full completion. The Markdown attempt history includes the execution order so a correction can be matched to its original execution.

**QA-001E-002** came from using the first workspace response for both fixture observations. The reviewed runner accepted a save after a real membership removal or a role change that removed resource permissions. It also accepted an export after membership removal. The Simulated regressions verified that the mutations changed the real authorized workspace projection while the actor, fixture generation and control revision stayed the same.

The runner compares the selected workspace against the existing authorized list API before the first fixture read and again after the last fixture read. Both observations must match the workspace identity, name, status, membership role, resource-access eligibility and permission set pinned by the action. The final response supplies the verified context for recording or download. A workspace selection that changes and returns to its original value retires the pending action. The existing session transition and abort checks still fence realm changes, and the observations share the existing deadline. The permission projection is used in memory for action verification and its extra attributes are excluded from reports.

These reads remain separate observations. The runner rejects observed changes through the final workspace read and the current application selection check. It cannot establish an atomic snapshot across services or prevent a change immediately after a successful read. Resource-specific authorization remains the responsibility of the ordinary application operation. Rejected actions leave historical attempts intact. An operator can explicitly retry after the appropriate context is restored.

| Finding | Regression coverage |
|---|---|
| QA-001E-001 | Model checks for successive corrections, changed outcomes, preserved provenance, ineligible corrections, genuine reruns, generation constraints and unsupported journeys. UJ-025 browser coverage checks current results and export after a correction, then re-executes the documented stages to restore completion. |
| QA-001E-002 | Simulated browser cases revoke membership, archive a workspace and verify loss of a resource permission while membership and role remain active, and reject an export until access is restored. Both runtimes test a pending export across a workspace selection change. Stable-context recording and export continue to pass. |

The local runs against the reviewed source failed at the correction completion assertion and all three stale-workspace rejection assertions before the fixes were applied. [Model regressions](../../apps/web/tests/qa-runner-model.spec.ts) · [Browser regressions](../../apps/web/tests/qa-runner.spec.ts)
