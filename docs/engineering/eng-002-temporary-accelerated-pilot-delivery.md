# ENG-002 — Temporary Accelerated Pilot Delivery

ENG-002 allows earlier owner testing of AgentContext by deferring repeat hosted development regressions during a bounded M6/M7 delivery interval. Standard ENG-001 remains the default. ENG-002 itself uses exact-head legacy CI and labeled comparison under ENG-001. Integration, activation, controlled live operations and pilot acceptance each require their own evidence and authorization.

## Baseline and workflow inventory

The implementation baseline is `4dfaad3a26ed14605cd7007666336088bbd7fa6f`, fetched from `origin/main`. PRs [#66](https://github.com/thepembeweb/agentcontext/pull/66), [#67](https://github.com/thepembeweb/agentcontext/pull/67) and [#86](https://github.com/thepembeweb/agentcontext/pull/86) were merged. [PR #87](https://github.com/thepembeweb/agentcontext/pull/87) and the controlling [M7/M8 amendment in PR #88](https://github.com/thepembeweb/agentcontext/pull/88) were open at baseline inspection. PR #87 had a [successful labeled comparison](https://github.com/thepembeweb/agentcontext/actions/runs/48368092447) and [legacy CI](https://github.com/thepembeweb/agentcontext/actions/runs/48366591840) in progress at that inspection. Verify the final head's required validation before activation.

| Workflow and file | Baseline triggers and scope | Evidence and illustrative runtime |
| --- | --- | --- |
| CI, `ci.yml` | Automatic on PR open/update/reopen and `main` pushes. Manual dispatch. Full offline, mock and simulated browsers, Mongo migrations/conformance, IAM, execution, knowledge, queue, retrieval, both credential providers and vault isolation. | Three legacy job conclusions, exact checkout SHA in job logs and failure diagnostics. Historical median job minutes 49.88 offline, 19.88 MongoDB, 17.42 secret management. Browser steps contributed medians of 12.10 and 19.80 minutes. |
| CI Development, `ci-development.yml` | PRs to `main` on open, update, reopen and ready-for-review. Runs in shadow when `CI_TIERED_DEVELOPMENT=true` or for the original ENG-001 branch. Impact planner can expand to full coverage. | `Development validation` verifies every selected job in the attempt. Shadow was skipped on PR #87, so no applicable elapsed time was observed. |
| CI Acceptance, `ci-acceptance.yml` | PR label event on `main` PRs. Suites run when a maintainer applies `ci:compare-full`. Manual exact-head dispatch from `main` or integrated `main` dispatch. No implicit run on ordinary pushes. | `Comparison evidence` or `Full acceptance evidence`, attempt-specific receipt and all four browser shards. First optimized historical comparison elapsed 18.27 minutes. |
| Validation suites, `ci-suites.yml` | Reusable workflow called by Development or Acceptance. Scope from the caller. Offline, persistence/migrations, knowledge/retrieval, queue, credential custody and both-provider tests, four mock/simulated browser shards. | Job results, browser counters and failure artifacts. Caller aggregates. No separate workflow elapsed time. |
| Windows Compatibility, `windows-compatibility.yml` | Manual dispatch only. Builds and tests owner bootstrap, ingestion and boundaries. | `smoke` and job logs. Most recent completed run inspected was [about 2m 52s](https://github.com/thepembeweb/agentcontext/actions/runs/46004796095). |

All five files are under `.github/workflows/`. This baseline has no scheduled, dedicated scanner, release or deployment workflow. The security coverage above comes from regression and isolation checks. Actual deployment, provider and live acceptance remain subject to the milestone runbooks and owner approval. No workflow here applies infrastructure or dispatches a live operation. Historical timings are observations from [ENG-001](eng-001-ci-performance-optimization.md), before this change. Legacy offline is the recurring critical path. Explicit label comparisons add a second full pass when requested.

## Mode and exact scope

The owner controls one GitHub Actions repository variable, `CI_VALIDATION_MODE`. Absent, `standard`, or any invalid value selects standard behavior. Only the exact value `accelerated-pilot` enables deferral. Set `ci:eng-002` on an eligible same-repository PR into `main` to opt it in. The label is evaluated on the next normal legacy PR event and does not trigger or cancel existing validation itself. While active, normal pushes to the existing `main` branch also use the reduced automatic scope. Forks, unlabelled PRs, PRs targeting other branches, force pushes and manual dispatches retain standard scope. Plan the active window around approved package integration. Restore standard temporarily if a main push requires full automatic execution.

| Legacy job | Deferred when the automatic run is eligible | Continues to run automatically |
| --- | --- | --- |
| `offline (ubuntu-24.04)` | Chromium installation and both unsharded Playwright suites. | Workspace and root lint, typecheck, unit and contract tests, offline AWS regressions and planning, boundaries, OpenAPI and build. |
| `mongodb` | Local queue integration, Atlas Local retrieval integration and their service setup/teardown. | Mongo migration apply/status/index verification/validation, adapter conformance, Mongo integration, IAM, execution and knowledge suites, queue infrastructure check and retrieval conformance. |
| `secret-management` | Provider-specific GitHub onboarding/credential/read integrations, AWS onboarding/verification/session/tool provider integrations and Atlassian onboarding integration with their fixture recreations. | Secret conformance, offline acceptance planning, MongoDB secret integration, the core credential integration for both secret providers, and workload/key isolation regression. |

Each legacy job keeps its original check name and finishes with an explicit failing deferral step if its retained checks passed. The scope summary records the candidate and incompleteness. Earlier retained failures still fail the job and are distinguishable in the logs. A green scope job, skipped step or manual targeted run is insufficient evidence of full validation. No full evidence receipt is issued by legacy CI. ENG-001 comparison already requires a label event. Defer that routine request administratively for eligible packages and track its groups and browser shards. Existing comparison requests, trusted dispatch, shadow development, the reusable suites and Windows smoke remain available with their original evidence behavior.

## Activation and required checks

1. Confirm ENG-002 independent review and its passing final-head legacy CI and labeled comparison. Preserve the baseline commit above, `ci.yml`, `ci-development.yml`, `ci-acceptance.yml`, `ci-suites.yml`, `windows-compatibility.yml`, and ENG-001 version 2 identity logic in Git.
2. Confirm PR #88 is merged and reconcile this policy with accepted main. Verify PR #87's applicable exact-head checks are complete. Preserve those runs and their conclusions.
3. Have the owner export active classic branch protection, repository and organization rulesets, exact check names and app bindings, strict/up-to-date settings, merge queue and review requirements. The authenticated branch endpoint reported `protected: false` and empty classic status contexts at inspection. Detailed protection and effective rules returned HTTP 403. Confirm those settings in GitHub before activating.
4. Assess the three legacy checks listed above. Any one configured as required will block an accelerated merge because it deliberately concludes with failure. Use full validation on that candidate if it satisfies the effective exact-head rule. Otherwise keep standard mode until separately authorized temporary settings are recorded and applied. If settings need a change, record the rule IDs, check names/app bindings, existing and proposed settings, owner authorization and the restoration order. Keep mandatory security, review, merge queue and deployment enforcement. A maintainer dispatch conclusion attaches to the dispatch ref and may not satisfy a required PR context. `Development validation`, `Comparison evidence` and `Full acceptance evidence` retain existing behavior. No administrative setting is changed by this PR.
5. Verify applicable mandatory evidence can still be produced, the current release and deployment gates remain enforceable, and the owner explicitly authorizes integration and activation. Merge under standard CI. After integration set the repository variable in **Settings → Secrets and variables → Actions → Variables** and record who activated it, when, which packages are eligible and the M7.8 restoration obligation in the register. Only maintainers should apply the opt-in label after checking applicability. Verify the first eligible run's retained results and explicit deferred conclusions.

### Main-push scope and operational review disposition

ENG-002-001: ordinary main pushes during the explicitly activated interval have repository-wide routine legacy deferral; unlike PRs, main pushes are not scoped by the opt-in label. This is an operational scope limitation, not a per-package enforcement mechanism. Before activation, record the authorized interval, eligible integration scope and designated operator in the register. Before any noneligible integration, policy change, mandatory full-validation event, or work requiring full automatic checks, restore standard mode and verify its effective setting. Serialize mode changes with merges; do not assume a variable change retroactively affects queued or running jobs. Verify the actual scope selector and check logs for each relevant run. A mistaken deferral remains an open obligation and requires the appropriate standard validation before relying on that candidate. This disposition does not authorize broader security, release or live deferrals.

ENG-002-002: an intentionally incomplete check is not a passing test or an override of an effective required check. Inspect the individual retained steps and the explicit terminal deferral marker. If any retained step fails, or the logs are absent or ambiguous, treat the candidate as not validated; investigate and resolve the actual failure before integration. Record retained outcomes and deferred suites separately. Require the owner to confirm the effective repository and organization rules, check bindings and review requirements before activation; keep standard mode if these cannot be established or if the required checks cannot be satisfied through normal authorized validation. No protection change is authorized by this disposition.

## Package requirements and independent review

| Change surface | Required minimum direct evidence |
| --- | --- |
| Documentation | Consistency, internal links and applicable static checks. |
| UI | Component tests and relevant browser journeys. |
| API or contracts | Affected API integration, changed contracts, transport parity and OpenAPI parity. |
| Agent runtime | Execution, checkpoint, invocation and recovery regressions. |
| Approvals | Exact binding, expiry, consumption and current authority tests. |
| Credentials | Both-provider custody and lifecycle tests where applicable, including rotation and recovery. |
| Connectors | Exact provider resource scope, current permissions, result disclosure and recovery. |
| Knowledge | Ingestion, retained provenance, authorized publication and retrieval. |
| Persistence | Published migration continuity, schema checks and adapter conformance. |
| Deployment | CDK synth, reviewed configuration and separately authorized actual isolation evidence. |
| Security remediation | Focused deterministic regression coverage and independent verification. |

Run changed-package typecheck, affected lint, relevant unit and integration tests, dependency boundaries, appropriate production builds and `git diff --check`. Widen coverage for shared code, contracts and infrastructure. Record exact commands, outcomes and every unexecuted validation. A failed test or absent applicable security evidence blocks integration. Run an affected suite locally with appropriate fixtures or request exact-candidate hosted validation when the evidence requires it. The independent reviewer may expand coverage or require complete hosted validation.

The reviewer verifies accepted main, exact candidate, scope and architecture, current authority, failure/recovery behavior, local and hosted evidence, migrations, open findings and each deferred obligation. The implementer cannot approve their own work. Obtain explicit owner merge authorization. Use [the deferred validation register](eng-002-deferred-validation-register.md) for each integrated package. Record implementation, deferred hosted validation, controlled live acceptance and pilot acceptance separately.

Tenant and workspace boundaries, current authorization, human approval integrity, credential custody and key isolation, exact provider binding, non-idempotent mutation safety, rotation/recovery, current result disclosure, publication authority, retained provenance and migration integrity require direct regressions. Preserve M6.9e-P02-001 authority dependency integrity, M6.9e-P02-002 retained GitHub provenance and M6.9e-P02-003 deployment evidence. Keep selected-secret-provider compatibility, applicable actual AWS/GitHub/Atlassian verification, background credential delegation, physical protected-workload isolation, controlled live approval and M6.12 integrated acceptance. Keep affected live capabilities gated until all applicable findings and checks are satisfied. Local synthetic tests and service emulators do not establish actual isolation or service compatibility.

## Applicable packages

| Package | Validation strategy |
| --- | --- |
| M6.10e | Complete existing ENG-001 validation before activation. |
| M6.10f | Targeted development evidence and applicable integrated acceptance. |
| M6.9e-P02 remediation | Direct security regressions and independent finding disposition. |
| M6.11B.2 | Focused background authority, delegation and recovery regressions. |
| M6.12 | Applicable integrated live acceptance remains mandatory. |
| M7.1, M7.2, M7.P1 | Targeted pilot preparation. Actual deployment/isolation needs separate owner approval and evidence. |
| M7.8 | Restore standard before commencement and run comprehensive acceptance. |
| M8 | Standard ENG-001. |

The accepted roadmap and its predecessors govern commencement. This policy cannot authorize M7 scope from a proposed roadmap amendment.

## Manual validation

Use GitHub Actions dispatch permission or an authorized maintainer. Identify the exact candidate SHA, current baseline and run attempt. Inspect the actual checkout and retain run links/artifacts. Run legacy full on the integrated ref or on a branch pointing to the candidate. Select a legacy job for targeted hosted evidence if appropriate.

```powershell
gh workflow run ci.yml --ref CANDIDATE_REF -f suite=full -f candidate_sha=EXACT_40_CHARACTER_SHA
gh workflow run ci.yml --ref CANDIDATE_REF -f suite=secret-management -f candidate_sha=EXACT_40_CHARACTER_SHA
gh workflow run ci-acceptance.yml --ref main -f pull_request=PR_NUMBER -f candidate_sha=EXACT_40_CHARACTER_SHA
gh workflow run ci-acceptance.yml --ref main
```

Other targeted legacy selections are `offline` for browser and offline checks and `mongodb` for full persistence, knowledge, queue and retrieval. The default legacy dispatch scope is full. Omit the SHA only when intentionally dispatching the current ref and recording the run's resolved SHA. For policy-changing PRs, request exact-head legacy CI in standard mode and apply `ci:compare-full` to the PR. Remove and reapply the label after SHA/baseline movement. Trusted ENG-001 exact-head dispatch rejects a changed policy digest. It retains its existing evidence semantics. Full acceptance covers all four browser shards, all six groups, both secret-provider integrations and aggregation in the same attempt. The version 2 digest changes for `ci.yml` and the new `scripts/ci/legacy-mode.test.mjs`. The digest algorithm, impact planner, evidence verifier and full-suite workflows retain their behavior.

## Restore standard at the start of M7.8

1. Set `CI_VALIDATION_MODE=standard` or remove the variable. Remove active `ci:eng-002` labels and record restoration date, owner and SHA. Keep intervening approved standard CI improvements.
2. Compare the five workflow identities and accepted subsequent changes against the baseline. Run `actionlint`, `node --test scripts/ci/*.test.mjs` and `git diff --check`. Confirm a new ordinary PR event and normal main push run all original legacy jobs including the browser steps. Confirm manual dispatch, label-triggered comparison, verification and receipt artifacts. Prior accelerated runs remain historical.
3. Restore any separately authorized protection changes from the recorded rule snapshot. Verify settings in GitHub and require original independent review and owner merge authorization. Verify expected check names, app bindings and merge-queue behavior before relying on the restored rules.
4. Pin the exact integrated candidate and run the complete applicable ENG-001 process, legacy checks, mock and simulated browser shards, Mongo persistence/migrations, credential and connector regressions, knowledge and retrieval, execution, approval and queue suites. Obtain applicable controlled deployment, selected-provider and live evidence.
5. Exercise the core internal pilot journeys with approved personas and scoped data. Cover Agent and Knowledge Workspace, approved integrations, governed approvals, artifacts, applicable durable tasks and recovery. Use [QA-001](../../specs/engineering/qa-001-developer-testing-experience.md) to record results. Independently verify the candidate, enabled capabilities, residual limitations, stop conditions and each register obligation. M7.8 needs complete integrated evidence and explicit pilot approval.

If integrated validation finds a defect, open **M7.8-R01 — Integrated Regression Remediation** with the observed failure, severity, affected subsystem, exact failing candidate and deterministic reproduction where appropriate. Keep fixes narrow and add regression coverage. Independently review the remediation and repeat full integrated validation on the corrected candidate. Use R02, R03 and later rounds only for actual findings. Close register obligations individually with mapped evidence. Pilot acceptance waits for applicable blocking findings and deferred obligations to be resolved.
