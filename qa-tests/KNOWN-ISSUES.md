# Known issues and acceptance gates

The integrated development QA baseline is `752485fdc6192bd87962d9f4557ee7666f0f605e`. See the [integrated acceptance record](../docs/engineering/qa-001-integrated-acceptance.md). The [QA-001 specification](../specs/engineering/qa-001-developer-testing-experience.md) and [roadmap amendment](../specs/14-implementation-package-roadmap.md) record an owner-authorized **development-testing merge exception for PR #71**. Its outstanding security findings and live gates still apply. [Owner merge exception](https://github.com/thepembeweb/agentcontext/pull/71#issuecomment-7479928320).

| Finding | Status and consequence for this catalogue |
|---|---|
| M6.9e-P02-001 | Open. Ordinary database authority over authorization dependencies remains a concern. A passing browser denial exercises the local policy path and does not establish deployment-level authority isolation. |
| M6.9e-P02-002 | Open. Retained source provenance downgrade remains a concern. The synthetic source withdrawal test checks supported current-authority behavior. |
| M6.9e-P02-003 | Open. Exact-candidate protected deployment evidence is incomplete. An isolated developer runtime cannot close this evidence requirement. |
| M6.10c-001 | Closed — deterministic source acceptance, PR #83 merged. An exact admission receipt determines whether recovery requires fresh consent or retains possible late custody. Live/provider/deployment gates remain open. [M6.10c-R01](../docs/milestone-6/m6.10c-r01-refresh-retirement-recovery.md) |
| M6.10c-002 | Closed — deterministic source acceptance, PR #83 merged. A persisted operation cursor progresses through historical custody, and unresolved custody holds the grant. Live/provider/deployment gates remain open. [M6.10c-R01](../docs/milestone-6/m6.10c-r01-refresh-retirement-recovery.md) |

| Gate | Accepted evidence and remaining dependency |
|---|---|
| Actual selected-provider service compatibility | Outstanding where required by the selected protected composition. Local MongoDB/Moto and fixture conformance are separate evidence. [Provider foundation](../docs/milestone-6/m6.11a-secret-management-foundation.md) · [Roadmap](../specs/14-implementation-package-roadmap.md) |
| Actual AWS controlled live acceptance | M6.8e documents a protected composition and controlled acceptance plan. Separately approved real AWS, upstream observations and isolation evidence remain outstanding. [M6.8e](../docs/milestone-6/m6.08e-live-aws-acceptance.md) |
| Actual GitHub controlled live acceptance | M6.9e adds management and protected deployment paths. Controlled live approval, actual selected-provider compatibility, upstream observations and recovery remain open. [M6.9e](../docs/milestone-6/m6.09e-github-management-live-acceptance.md) |
| Actual protected deployment isolation | Exact-candidate Linux deployment isolation is unverified in the accepted QA baseline. Local probes and separate process/container tests are implementation evidence. [QA-001](../specs/engineering/qa-001-developer-testing-experience.md) |
| Atlassian external OAuth | Independent site-restricted Offline OAuth design/verification was approved for conformance. External registration requires a separate decision. Managed installation remains blocked. [M6.10](../docs/milestone-6/m6.10-live-atlassian-connectors.md) |
| Atlassian protected operations | M6.10c supplies deterministic activation and protected refresh. M6.10d.1 covers protected Jira reads. M6.10d.2-R01 covers Independent consent, exact approval, token preparation after expiry or restart, and safe unissued-attempt recovery. M6.10d.3 exercises protected Task creation with deterministic Jira responses. An ambiguous issue requires operator review unless the original dispatch supplies attributable evidence. Live Jira, selected-provider compatibility and protected deployment isolation remain open. [M6.10d.2](../docs/milestone-6/m6.10d.2-independent-jira-write-authority.md) · [M6.10d.3](../docs/milestone-6/m6.10d.3-protected-jira-task-creation.md) |
| Durable background execution authority | Local scheduling, task/trigger/delivery persistence and simulated background observations exist. Live dispatch authority, scheduling integration and recovery gates remain separate. [Task foundation](../docs/milestone-6/m6.11b-triggers-durable-tasks-artifacts.md) · [Tasks spec](../specs/15-agent-tasks-notifications.md) |
| M6.12 integrated acceptance | Open. End-to-end conformance, selected provider, recovery and model/retrieval quality prerequisites remain the roadmap gates. [Roadmap](../specs/14-implementation-package-roadmap.md) |
| M7 production readiness | Open. M7 follows M6 acceptance and requires approved deployment, physical isolation, operational recovery, security and production acceptance evidence. [Roadmap](../specs/14-implementation-package-roadmap.md) |

## Local limitations

- Browser mock is page-local and uses labelled execution replay. Simulated API stores operational data in process memory and resets session state on generation replacement and restart. [Runtime guides](README.md)
- MongoDB integration suites and operator commands each exercise their own supported slice. A durable repository does not establish a unified durable application start. [Durable local](environments/durable-local.md)
- QA profiles prepare the documented fixtures and Scenario Lab still controls replacement and faults. Use DEVUI for eligible fixture persona handoffs and local manual result tracking. [Interactive runner guide](runner-guide.md)
- Runner sessions live in the current page and clear on reload. There is no shared QA result store. The report shows application build identity as unavailable. Verify manual prerequisites and each stage's expected state directly in the app. Workspace and fixture verification are sequential observations. Report redaction covers recognized patterns. Review free text before sharing. Automatic Playwright generation remains deferred. [Runner guide](runner-guide.md) · [QA-001E evidence](../docs/engineering/qa-001e-interactive-runner.md)
- Playground Workspaces, public artifact sharing and advanced enterprise skill lifecycle remain future scope. [Implementation inventory](CAPABILITY-INVENTORY.md)

## Validation policy

The checked-in [legacy CI](../.github/workflows/ci.yml) runs on pull requests and has no documentation path filter. [ENG-001](../docs/engineering/eng-001-ci-performance-optimization.md) keeps legacy checks during the shadow rollout. The impact-selected development workflow is conditional and its documentation allowlist covers paths in `docs/`, root `README.md` and top-level specs. The new root catalogue paths are outside that allowlist and trigger the planner's conservative full-suite fallback. The engineering policy requires fresh exact-candidate full evidence before independent review. Record actual job SHAs and results in the candidate handoff; local link checks and focused regressions complement these gates.
