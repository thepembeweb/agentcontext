# AWS Connector V1 — organisation-owned cross-account access

Status: approved product direction; implementation staged in M3–M8. Defines Managed AWS onboarding; Independent mode supports temporary credentials or workspace-specific roles.

## Ownership and scope
One organisation-owned connector per AWS account and access profile (V1 pilot: one account, read-only profile, multiple regions). One CloudFormation stack and IAM role can serve all authorised users and agents. Organisation owners manage connectors and explicit workspace shares; workspace owners manage permitted local usage within the share, never expand upstream privileges. Active membership, workspace share, connector-use grant, tool policy and resource/region scope are mandatory for execution. Organisation ownership alone does not grant resource access. No per-user AWS stack or credentials. Shared role does not inherit individual AWS IAM permissions. Separate roles/connectors for stronger AWS-enforced boundaries are future extensions.

## Onboarding
1. Organisation owner enters 12-digit AWS account ID and selects regions; connection name optional. V1 uses a predefined Lambda/CloudWatch read-only capability profile.
2. Server creates pending connector with unique unpredictable External ID, unique deterministic role name/path and expected ARN (validate AWS partition; V1 commercial aws partition). Prevent duplicate active account/profile connectors and concurrent setup collisions.
3. Generate versioned CloudFormation template with exact AgentContext workload role principal, sts:AssumeRole trust conditioned on connector External ID, and least-privilege service permissions. Provide console quick-create link in new tab; template contains no credentials. Customer AWS administrator signs in, reviews and acknowledges named IAM resource creation, deploys stack. Account ID alone grants no access. IAM role is account-global; stack region is a deployment detail.
4. AgentContext derives expected ARN; no manual ARN entry required for guided setup. Persist pending state so setup can resume. Bounded backoff verification and manual retry; do not claim stack completion from STS success alone.
5. Backend assumes expected role using its own workload identity, verifies assumed account via GetCallerIdentity and probes required read operations in selected regions. Reject wrong account, role, external ID or insufficient required capabilities. Activate only after successful verification. IAM propagation delays handled as retryable. Show actionable errors without secrets.
6. Share connector with authorised workspaces. Users need no AWS console access for ordinary use.

## Data and lifecycle
OrganisationAwsConnector: id, organisationId, accountId, partition, name, accessProfile, enabledRegions, roleArn, externalId, stackName, stackRegion, templateVersion, status, capabilityVerification, createdBy, timestamps, lastVerifiedAt. ConnectorWorkspaceShare: connectorId, organisationId, workspaceId, allowedCapabilities, allowedRegions, status, grantedBy, timestamps. User/tool grants use shared IAM; extend resource model explicitly rather than treating an organisation connector as a workspace-owned resource.
Statuses: pending_setup, verifying, connected, insufficient_permissions, disconnected, disabled. Support retry, reverify, disable, revoke share, template upgrade guidance. Disable/revocation blocks new calls and invalidates local credential caches; already-issued AWS sessions may survive until expiry or AWS-side revocation. Customer removes stack/trust to revoke upstream access. No automatic destructive stack deletion.

## Runtime
Tool gateway resolves connector from trusted execution context; never accept arbitrary model-supplied ARN, account, External ID or credentials. Check active identity (or explicit scheduled execution principal), membership, share, connector-use grant, tool policy and region/resource constraints on every invocation and resume. AWS IAM is an additional boundary, not a replacement for application policy. Use AWS SDK v3 and STS AssumeRole in live mode; own workload identity has scoped sts:AssumeRole permission. Cache temporary credentials server-side by connector and effective role/session scope with expiry, refresh and isolation; never expose secrets to browser, model, logs, traces or artifacts. MongoDB stores configuration only; no permanent customer AWS keys in V1. Use least privilege, no broad managed ReadOnlyAccess; restrict actions/resources/regions where AWS supports them. Logs access separately scoped; redact sensitive results. No write tools in initial live profile. Audit actor/execution, workspace, connector, account, region, tool, outcome, correlation ID and AWS request ID where available; use session naming/source identity where configured and compatible with cache attribution. Scheduled Scouts use explicit service/execution identity and reauthorise each run.

## Milestones
M2: establish common connector mode contracts; do not implement AWS onboarding here.
M3: organisation connector contracts, workspace sharing, simulated onboarding/verification, Lambda tools and actual LangGraph consumer; browser mock and simulated use synthetic fixtures only.
M4: tool policy and audit integration, negative tests.
M5: shared connector reuse by Scouts and showcase.
M6: live SDK/STS, CloudFormation onboarding, durable MongoDB configuration, real integration tests.
M7: pilot threat review, mandatory operational security, revocation/rotation, essential monitoring and actual deployment isolation validation before approved live actions. M8: comprehensive production threat model, advanced monitoring, operational hardening and production acceptance. See spec 14 for unchanged live gates.

## Acceptance
- Twenty users and multiple authorised workspaces/agents reuse one connector, one stack and one role; onboarding another user requires no AWS setup.
- Unshared workspace, nonmember, denied user/tool, disabled connector and out-of-scope region fail before AWS calls.
- Wrong account/role/External ID and missing required permissions cannot activate connector.
- Pending setup resumes; retry is bounded; duplicate setup prevented.
- No AWS secrets in DTOs, logs, browser or model; temporary credentials refresh and cache invalidation tested.
- Revoked shares and memberships block subsequent calls and resumed/scheduled runs.
- Mock/simulated use shared contracts and policies without external credentials; live never silently falls back to mocks.
- Audit attribution preserved even when AWS role is shared.
- Production policy and CloudFormation template reviewed and integration-tested in controlled AWS accounts before release.

The [M3.8 simulated AWS connector implementation](../docs/milestone-3/m3.08-simulated-aws-connector.md) documents the cumulative five-second offline verification deadline, audited claim recovery, exclusive synthetic session expiry, regional inventory, share revisions and protected dispatch evidence.

The [M3.9 Lambda tool library](../docs/milestone-3/m3.09-lambda-tool-library.md) consumes the verified connector directory through the protected gateway and documents exact tool versions, evidence semantics and replay.

## Workspace connector access modes
Managed (default) uses explicitly shared organisation connectors; Independent uses workspace-owned provider-supported credentials. Both workspace types use the same resolver, policy and provider ports. Resource Groups optional; direct resource bindings supported. M2 adds mode and simulated knowledge connectors; M3 agent bindings and AWS simulation; live adapters M6. See [connector access modes](12-connector-access-modes.md).
