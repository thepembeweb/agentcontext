# ENG-002 deferred validation register

No packages have been integrated under ENG-002. Record the owner-authorized activation and restoration in this file. Record any separately authorized temporary GitHub rules with the before/after settings and restoration evidence.

| Event | Owner authorization | Date | Main SHA and scope | Workflow and rules evidence |
| --- | --- | --- | --- | --- |
| Activation | Pending | Pending | Pending | Pending |
| Restoration at M7.8 | Pending | Pending | Pending | Pending |

## Package entry template

Copy this entry for every package integrated during the active interval. Keep the original evidence and add dated progress against it.

- Package ID and PR
- Accepted candidate SHA, accepted main baseline SHA and resulting merge SHA
- Local validation commands and individual outcomes, including failures and unexecuted checks
- Deferred hosted groups and deferred browser shards or legacy modes
- Applicable security regressions, migration impact and controlled provider/deployment evidence
- Known failures, outstanding findings and reviewer disposition
- Independent reviewer, exact reviewed candidate and explicit owner merge authorization
- Required final regression coverage for each deferred item
- Closure status and dated evidence for each obligation

Use **Deferred**, **Locally validated**, **Reviewed for integration**, **Requires remediation**, **Fully validated**, or **Closed**. These statuses describe the recorded scope. Track implementation acceptance, hosted validation, controlled live acceptance and pilot acceptance separately. For closure, map current integrated evidence to the original obligation and record independent disposition. An unrelated successful run cannot close an obligation.

## M7.1 pilot CDK infrastructure

- Draft [PR #98](https://github.com/thepembeweb/agentcontext/pull/98). Accepted main is `e77d30a0d27c8865c7c0421545ebc5fc4a105062`. The PR head identifies the exact review candidate. Implementation commit `f594b653e01a78a25f7600042a53c449cedbcc99` precedes this evidence-only commit. Integration and merge authorization remain pending.
- Verified `CI_VALIDATION_MODE=accelerated-pilot` and applied `ci:eng-002`. Authenticated branch REST reported no classic check contexts. Admin GraphQL showed a personal repository, zero classic protection rules, zero repository or inherited rulesets, and no protection rule bound to main. Detailed REST protection and rules endpoints returned HTTP 403. No administrative settings were changed.
- Locally validated strict offline CDK synthesis and artifact equality, seven CDK assertions, six MongoDB pilot TLS cases, the disabled-dispatch regression, dependency boundaries, OpenAPI and workspace lint. Local container smoke without network or configuration confirmed ordinary API and publisher fail closed. The concurrent full API test invocation reported default test timeouts. Follow exact-head hosted checks and record retries in the PR.
- Expected deferred hosted obligations on the labelled candidate are mock and simulated browser suites, local queue and Atlas Local integration, and provider-specific compatibility. Confirm against the exact SHA's legacy scope job and retained step outcomes. Keep each obligation open until matching M6.12/M7.8 evidence or explicitly authorized exact-candidate validation closes it. The initial unlabelled candidate's legacy workflow, if present, does not establish the labelled candidate's coverage.
- No published migration was changed. Live provider compatibility, actual MongoDB role grants, workload isolation, controlled connectors, background authority, deployment and cleanup remain separate acceptance gates. Independent review and recorded owner merge authorization remain pending. [Milestone evidence](../milestone-7/m7.1-minimal-pilot-cdk-infrastructure.md)

## Operational activation observation and M7.1-R01

- GitHub reported `CI_VALIDATION_MODE=accelerated-pilot` with creation and update metadata `2026-12-10T15:25:56Z`. This is a settings timestamp. The earliest observed accelerated legacy run after that timestamp was [run 48600402137](https://github.com/thepembeweb/agentcontext/actions/runs/48600402137) on `main` at `e77d30a0d27c8865c7c0421545ebc5fc4a105062`. Offline, MongoDB and secret management reached the explicit deferral markers after retained checks passed. Its main push demonstrates the repository-wide scope of operational deferral.
- Formal authorization, authorized start/end, eligible integration list and designated operator remain **pending owner disposition**. The policy's candidate list includes targeted M7.1, M7.2 and M7.P1 preparation. Policy or workflow changes require standard validation. The existing M7.8 restoration obligation remains. Admin GraphQL confirmed a personal repository, zero classic rules and zero repository or inherited rulesets, with no rule bound to `main`. No repository protection or variable was changed.
- Original M7.1 candidate `b733a75b9960eecf58a4f208bc02256eee943bbe`, [run 48622640356](https://github.com/thepembeweb/agentcontext/actions/runs/48622640356). Offline retained workspace/API and CDK checks passed. Offline and MongoDB reached explicit deferral markers. MongoDB queue and Atlas Local retrieval obligations remain open. The credential provider MongoDB timeout is a retained failure. The skipped isolation and compatibility steps in that job remain unvalidated.
- R01 uses the same draft and retains the accelerated check for historical comparison. The cumulative mandatory CDK workflow addition changes CI policy, so exact-head **standard legacy** and an explicit **full labelled comparison** are applicable. The PR records exact run, attempts and retained/deferred step outcomes. A current-base trusted dispatch requires matching validation policy digests. A full standard `ci.yml` dispatch on this PR's head runs without deferral. Record any actual retained failures separately and preserve closure evidence for each deferred suite.
- No formal activation or integration authorization has been assumed. The owner must disposition activation and restore standard policy for noneligible integration. Independent re-review and owner-authorized merge remain open. No deferred obligation is marked closed. [M7.1-R01 evidence](../milestone-7/m7.1-minimal-pilot-cdk-infrastructure.md#m71-r01-independent-review-remediation)

## M7.1-R02 reconciliation

R02 requests standard exact-head validation and a Tier 3 labeled comparison for the cumulative mandatory CDK workflow change. The earlier accelerated runs and the deliberate deferral markers remain historical evidence. No prior deferral is closed by the reconciliation itself. Formal activation, eligible integration scope, the authorized interval, designated operator and M7.8 restoration remain pending owner disposition. See the [R02 acceptance record](../milestone-7/m7.1-r02-main-reconciliation-and-integration-acceptance.md) and [exact hosted evidence](https://github.com/thepembeweb/agentcontext/pull/98).
