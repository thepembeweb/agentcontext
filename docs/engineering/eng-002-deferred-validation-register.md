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
