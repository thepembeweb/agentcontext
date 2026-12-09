# ENG-001 CI performance and validation optimization

## Baseline

The implementation starts at accepted main `37d81e55057e1b41fe5d8f19885c2a724862e05d`, which includes `ad3722059c7594172e37e324ec4cb6c8a507ce94`. The worktree uses Node 22.19.0, pnpm 10.26.0 and Turbo 2.5.6.

The [timestamped sample](eng-001-ci-baseline.json) covers 13 completed CI runs and 14 attempts. It includes the M6.8b documentation retry, AWS and GitHub credential candidates, remediation and two main runs. GitHub's attempt and job endpoints supply the timestamps. Runner minutes sum job runtime, including setup and teardown. Workflow elapsed time runs from attempt start to completion. The median first-attempt delay from workflow start to the first job start was 2 seconds. GitHub's attempt endpoint lacks a reliable enqueue timestamp for the retried attempt. The sample has too few observations for a reliable P95.

| Job or step | Observations | Median (min) | P95 | Observed runner minutes | Failed |
| --- | ---: | ---: | --- | ---: | ---: |
| Offline job | 14 | 49.88 | Insufficient sample | 620.07 | 4 |
| MongoDB job | 14 | 19.88 | Insufficient sample | 278.52 | 0 |
| Secret management job | 14 | 17.42 | Insufficient sample | 227.85 | 2 |
| Frozen installation | 42 | 0.06 | Insufficient sample | See sample | 0 |
| Workspace lint | 14 | 4.70 | Insufficient sample | See sample | See sample |
| Typecheck | 13 | 4.90 | Insufficient sample | See sample | See sample |
| Workspace test | 13 | 5.48 | Insufficient sample | See sample | See sample |
| Contracts wrapper | 13 | 4.82 | Insufficient sample | 58.78 | See sample |
| Workspace build | 13 | 0.98 | Insufficient sample | See sample | See sample |
| Browser installation | 13 | 0.38 | Insufficient sample | See sample | See sample |
| Mock browser | 13 | 12.10 | Insufficient sample | 153.40 | See sample |
| Simulated browser | 10 | 19.80 | Insufficient sample | 195.35 | See sample |
| Mongo replica and standalone startup | 14 | 0.39 | Insufficient sample | See sample | See sample |
| Mongo adapter integration | 14 | 1.38 | Insufficient sample | See sample | See sample |
| Queue integration | 14 | 7.18 | Insufficient sample | See sample | See sample |
| Atlas Local startup | 14 | 0.63 | Insufficient sample | See sample | See sample |
| Atlas Local retrieval | 14 | 2.81 | Insufficient sample | See sample | See sample |
| Credential stack startup | 12 | 0.57 | Insufficient sample | See sample | See sample |
| Credential recreation, by phase | 9–12 | 0.12–0.18 | Insufficient sample | See sample | See sample |
| AWS verification, both providers | 12 | 2.38 | Insufficient sample | See sample | See sample |
| AWS STS, both providers | 9 | 1.15 | Insufficient sample | See sample | See sample |
| GitHub onboarding, both providers | 12 | 1.04 | Insufficient sample | See sample | See sample |
| GitHub workload on historical feature branch | 3 | 1.30 | Insufficient sample | See sample | See sample |

The first 13 attempts consumed 1,061.67 runner minutes. Including the retry, the total was 1,126.44. Four attempts failed, one of 13 runs was retried, and offline supplied the last finishing job in 13 of 14 attempts. Run 47496166852 tested an older GitHub remediation head for about 52 elapsed minutes after 47496364803 was created for its replacement. Across five superseded runs in the sample, jobs consumed 250.57 runner minutes after a newer commit's run was created on the same PR branch. This is exposure, since cancellation needs time to propagate and clean up. The documentation retry is the reason to keep credential fixture recreation. The previous attempt also retained a browser trace for an intermittent mock failure. [Historical retry](https://github.com/thepembeweb/agentcontext/actions/runs/47444203294)

```mermaid
flowchart LR
  Event[PR or main push] --> Offline[Lint, typecheck, tests, and both browsers]
  Event --> Mongo[Mongo, IAM, execution, knowledge, queue, retrieval]
  Event --> Secrets[Both secret providers and isolation]
```

[ENG-002](eng-002-temporary-accelerated-pilot-delivery.md) defines a temporary scheduling exception for eligible pilot delivery. It requires independent review and explicit merge authorization, keeps labeled comparisons and trusted dispatch available, and requires restoration of standard CI at the start of M7.8. Use this ENG-001 procedure for the ENG-002 candidate itself and for work outside the activated scope.

## Validation tiers

Tier 1 runs the frozen install, selector and evidence tests, affected lint, typecheck and workspace tests, shared ESLint and boundaries. It runs OpenAPI validation with the affected contracts and targeted offline AWS units with credential impact. Tier 2 includes impacted integration jobs and browser modes. Both use the same PR run so that they supersede together. The offline job reports results independently of integration. Lint, typecheck and unit tests use separate Turbo phases to preserve the accepted CPU load within a runner. Tier 3 runs the complete [accepted gate inventory](eng-001-validation-inventory.md). A development fallback can run the full suite. Its result is still development evidence.

```mermaid
flowchart LR
  PR[Pull request update] --> Plan[Impact planner]
  Plan --> Fast[Shared and affected offline checks]
  Plan --> Integration[Selected integration jobs]
  Maintainer[Maintainer requests exact candidate] --> Full[Explicit full acceptance]
```

The planner compares Git objects with NUL-delimited paths and treats renames as a removal plus an addition. It reads pnpm workspace manifests at the candidate, walks all dependency types in both directions and feeds explicit package filters into Turbo. Turbo builds dependency prerequisites.

### R01 impact selection

ENG-001-001 addressed a gap in direct domain classification. A change to connector management, resource identity, workspace roles, tool permissions or approval policy could depend on the shape of the contracts graph or a matching filename to reach security integrations. Domain and other shared packages now select the complete suite at package level. These packages also influence execution admission, result disclosure, task authority, secret custody and authorization, so changes to unclassified files receive the same treatment.

Integration ownership supplies the minimum scope for every affected package, including transitive consumers. The planner records which owner changed or was reached through a dependency. Reviewed source and integration paths provide scoped API validation. Unclassified API source, direct MongoDB adapter changes, unregistered paths, invalid graphs, migration changes, unreconciled histories and validation policy changes all expand to full scope. See the [impact ownership inventory](eng-001-validation-inventory.md#r01-impact-ownership).

| Changed area | Selected integration groups in addition to shared offline checks |
| --- | --- |
| Shared connector management, an unclassified domain file, or shared execution authority | Persistence, knowledge, queue, credentials and browser |
| Dedicated AWS or GitHub credential-worker implementation | Persistence, credentials and browser |
| Simulated Knowledge strategy | Knowledge and browser |
| Durable Knowledge API implementation | Persistence, knowledge, credentials and browser |
| Isolated web component | Browser |
| Documentation | Shared offline checks only |
| CI policy change | Persistence, knowledge, queue, credentials and browser |

The planner regression tests load the real committed workspace manifests. They exercise domain connector management, governance, scope, identity and approval paths and verify consumer reasons for credentials, Mongo authorization, retrieval and durable tasks. A separate graph fixture verifies that a domain change receives full scope without a contracts edge.

```mermaid
flowchart LR
  Diff[Base and candidate diff] --> Owner[Workspace ownership]
  Graph[pnpm manifests] --> Owner
  Owner --> Closure[Dependencies and transitively affected consumers]
  Rules[Explicit security and service rules] --> Closure
  Closure --> Suites[Selected suites and reasons]
  Unknown[Unrecognized paths, history or graph] --> All[Full validation fallback]
```

## Full acceptance and concurrency

```mermaid
flowchart TD
  P[Verify candidate and current base] --> O[Complete offline]
  P --> D[Canonical Mongo and persistence]
  P --> K[Knowledge and Atlas Local retrieval]
  P --> Q[Queue and SQS emulator]
  P --> C[Both credential providers and isolation]
  P --> B[Two mock and two simulated shards]
  O & D & K & Q & C & B --> A[Current-attempt evidence]
```

Each job owns its runner and disposable service state. The Mongo, knowledge and queue jobs apply canonical migrations against their own fixtures. Credential services follow the accepted recreation sequence. R01 reconciles accepted main `49465c5d02c1c12909211d2dc375719f7adf7bf9` and mirrors the newly accepted GitHub credential workload gate, with both providers and its dedicated fixture recreation. Playwright keeps one worker, file-level sharding, existing test timeouts and existing mode skips. A Windows discovery check found 157 case identities in each mode, with 82 in shard 1 and 75 in shard 2. Each shard list is disjoint and their union equals the unsharded list. Hosted browser jobs retain only the case counters and the existing failed-test traces and contexts for three days.

The pinned setup uses the existing pnpm store cache and frozen lockfile. New Turbo runs use only local task caching. Build outputs are confined to declared dist directories, with source/configuration and dependency hashes and the Node/Vite build environment included. Lint, typecheck and tests run fresh. Hosted build cache entries remain within a job. GitHub's pnpm store caching stays scoped by its branch rules. Cross-run Turbo caches, browser binaries and Docker caches can be evaluated once cache hit and setup timings warrant the maintenance. Database, test outcomes, credentials and browser state are outside the cache.

```mermaid
flowchart LR
  Old[PR commit A runs] --> New[PR commit B arrives]
  New --> Cancel[Cancel A running jobs and replace any pending run]
  New --> Latest[Validate B]
  Main[Main push or explicit acceptance] --> Own[Separate run identity]
```

Legacy and development use separate PR-number groups and enable cancellation for PR events. Different PRs cannot cancel each other. GitHub replaces an existing pending member of a group and does not guarantee execution order. Unique legacy groups for main push and dispatch avoid dropping pending main runs. Explicit acceptance has independent run identities. Job cleanup uses existing unconditional teardown where possible. [GitHub Actions concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

### Operator procedure

On rollout candidates, apply the `ci:compare-full` label to a draft PR to request a comparison on the event's exact head. Remove and reapply the label for a fresh explicit run. A label already on the PR has no effect on subsequent pushes. The comparison executes the candidate's workflow and is interpreted alongside legacy CI and independent review. Before the new workflow exists on the default branch, the labeled pull request is the supported pilot entry point.

Once the workflow is present on main, run this from an account with Actions dispatch permission.

```powershell
gh workflow run ci-acceptance.yml --ref main -f pull_request=65 -f candidate_sha=EXACT_40_CHARACTER_HEAD_SHA
```

For an on-demand integrated main regression, omit both inputs. There is no recurring acceptance schedule. Full legacy validation runs on every integrated main push during the pilot. Labeled comparisons and manual dispatch remain available when explicitly requested. A main run cannot authorize a PR head.

```mermaid
flowchart LR
  Head[Read exact open PR head and main SHA] --> Request[Maintainer dispatches trusted main workflow]
  Request --> Test[All suites validate the candidate]
  Test --> Verify[Re-read head and main and verify this attempt]
  Verify --> Review[Independent reviewer verifies receipt]
  Advance[New head, base or policy] --> Obsolete[Previous receipt is obsolete]
```

A maintainer dispatch selects the workflow from main. Validation jobs check out the exact candidate with read-only contents permission and unset checkout credentials. Separate runner jobs resolve PR metadata and evaluate job results. The trusted gate requires main to be an ancestor of the candidate. Acceptance is bound to repository, PR, candidate, base, policy version and digest, workflow run and attempt. Rerun all jobs for usable fresh evidence. Reviewing after a new base or PR head requires fresh evidence. Full CI on the integrated main commit checks the actual merge result.

### R01 validation policy identity

ENG-001-002 addressed the original digest's focus on workflow files, CI scripts and Turbo configuration. Scripts in package manifests, test discovery, runtime setup and provider infrastructure could change while those original inputs stayed the same.

Policy version 2 hashes the sorted path, Git file mode and blob identity of each tracked validation input from the exact commit. The [validation policy inventory](eng-001-validation-inventory.md#r01-validation-policy-inputs) lists the file families and named entry points. Full-file hashing deliberately treats package metadata and dependency resolution changes as policy changes. It avoids keeping a second definition of validation command aliases or interpreting executable configuration. File additions, removals, renames and mode changes alter the digest. The calculator reads Git objects with replacement refs disabled, so local edits and Git traversal order do not affect the result. Missing anchors, malformed required metadata, invalid commits and policy paths that resolve to symlinks or submodules fail closed.

Trusted dispatch requires matching version 2 policies from the candidate and current main. Policy changes use legacy CI and the labeled comparison, with independent coverage review. The comparison records the candidate policy even while the base still uses only legacy CI. Ordinary source and test case bodies remain tied to the exact candidate and subject to independent review. Git-based tests exercise real command changes, substitutions, discovery changes, fixture and provider changes, additions, deletions and renames. Receipt tests also reject stale attempts and old or missing policy metadata.

```mermaid
flowchart TD
  Plan[Trusted plan enumerates job and shard names] --> Match[Match job names from this run attempt]
  Match --> Fresh[Verify head, base and policy again]
  Fresh --> Receipt[Record results and publish receipt]
  Match --> Failure[Reject missing, pending, skipped, duplicate, or failed required results]
```

## Branch protection transition and rollback

The repository branch endpoint reported `main` as `protected: false` and classic protection disabled. Detailed protection and ruleset endpoints returned HTTP 403. Effective ruleset, merge queue and mandatory review settings need owner verification. The implementation changes no administrative settings. Treat the established independent acceptance process and legacy full CI as the pilot requirements.

1. Compare exact-head legacy jobs and full comparison results, browser identities and provider/persistence gates. Keep existing check names until that comparison is accepted.
2. Enable `CI_TIERED_DEVELOPMENT=true` after owner approval to expand the shadow run. Confirm `Development validation` appears on PRs, including draft and docs-only changes, and fails closed for missing selected work.
3. After approval of equivalence, require the stable development aggregate as appropriate. Keep `Full acceptance evidence` as a separately verified receipt. Its trusted dispatch check attaches to the dispatch ref, so promoting it to a required PR-head check requires a trusted PR-head publisher or an owner-enforced required workflow. Preserve legacy PR checks until the owner verifies a supported exact-head enforcement path and any merge-queue coverage.
4. Only after the owner verifies the transition, make legacy PR validation opt-in. Keep full integrated-main validation. Roll back by restoring legacy full PR CI and its required checks before removing replacement check requirements, then disable the tiered variable. [GitHub required-check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

## Measurement and independent review

Use the baseline timestamp sample and compare the new run's attempt-specific job timings. Separate runner minutes from wall-clock elapsed time, and count setup, cache work, browser startup and canceled work. The baseline documents what was measured. A 4.82-minute median contract wrapper is the removed duplication. Shards shorten the sequential browser path with four installs and independent startup overhead. The first optimized pilot comparison completed in 18.27 minutes and used 89.77 runner minutes. Windows full workspace tests hit a 5-second timeout when Turbo combined lint, typecheck and tests. The isolated case and the existing sequential workspace-test command passed. The final workflow restores separate Turbo phases. The PR records measurements for the revised candidate. Total savings need a measured cycle after rollout. [First optimized comparison](https://github.com/thepembeweb/agentcontext/actions/runs/47516812568) The pilot deliberately spends additional runner time on legacy and comparison coverage.

| Scenario | Baseline evidence | Optimized measurement |
| --- | --- | --- |
| Documentation | M6.8b documentation run and retry | Shared checks only when reconciled. Hosted benchmark pending rollout |
| AWS connector change | M6.8b/M6.8c PR runs | AWS units and provider and persistence integration. Hosted scenario pending |
| GitHub change | M6.9c PR runs | Onboarding and provider matrix. Hosted scenario pending |
| Knowledge change | Knowledge job steps present in baseline | Mongo knowledge, retrieval and browser. Hosted scenario pending |
| Shared security or CI policy | Full validation in historical baseline | Full scope by policy |
| Full acceptance | 13 historical runs | Exact-head comparison of legacy and optimized suites |
| Rapid remediation | Overlap under old policy | PR cancellation by workflow group. Hosted rapid-push benchmark pending |
| Main push | Full main validation | Full main remains active; no scheduled run |

Record case counts, mode-specific skips and job durations from hosted artifacts and logs when benchmarking. Step timing cannot isolate API and web startup or report a cache-hit rate by itself. Use Playwright logs and Actions cache outputs for those measurements. Account billing and pricing were unavailable, so this report uses runner minutes.

```mermaid
flowchart LR
  Work[Focused implementation and remediation] --> Dev[Affected checks and security regressions]
  Dev --> Full[Explicit exact-candidate acceptance]
  Full --> Reviewer[Independent review of SHA, base, policy and results]
  Reviewer --> Main[Authorized integration and main validation]
```

For subsequent Codex assignments run focused suites during development, use the planner's selected checks and add regression cases for findings. Before independent review, reconcile latest main, run Windows checks where applicable, and request exact-head full acceptance. Handoff includes the accepted base, candidate SHA, impact plan, full run and attempt, job results, browser counts and any remaining limitations. The reviewer verifies those identities again before approving integration.

When a connector or persistence package adds a gate, update this inventory, the appropriate suite workflow, the package registration and impact tests together. Add any new full job or browser shard to the required identities and verify hosted comparison before relying on the revised policy.
