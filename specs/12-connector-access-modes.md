# Workspace connector access modes V1

Status: approved direction. Applies to both Knowledge and Agent Workspaces. Supersedes any requirement that all connectors be organisation-owned or all external connections use PATs.

## Workspace policy
Add connectorAccessMode: "managed" | "independent" to canonical workspace domain, DTOs, creation/update contracts and persistence. Managed is default for new workspaces. Modes mutually exclusive in V1; no implicit fallback or mixed mode. Existing workspaces with local bindings migrate to independent subject to organisation policy; empty workspaces default managed. Preserve existing IDs and access restrictions; never silently rebind credentials.

Managed: organisation-owned integrations explicitly shared with workspace, scoped by external resources, capabilities and regions. Independent: workspace-owned connectors using provider-supported credentials, for specialised agents, single/multiple repositories and quick testing. Organisation policy may prohibit independent mode or restrict providers, credential types, writes, scheduled use and credential lifetime. Workspace owner manages local connectors within policy; organisation owner manages shared connections and shares. No implicit resource access for organisation administrators.

## Approved M2 organisation restriction
The organisation policy contains `allowIndependentConnectors`, defaulting to true
for existing and new organisations. Only organisation owners may change it.
When false, new Independent workspaces, mode changes to Independent and use or
creation of workspace-owned external connectors are prohibited. Existing
workspaces, connectors, bindings, documents and execution history are preserved.
Affected connectors display `policy-blocked`; connector-derived content and
operations fail closed, while internal workspace features remain available.
Revalidate in-flight operations, invalidate credential and protected query caches,
and do not restart jobs automatically when the restriction is lifted. Policy
changes and direct denials are audited. Advanced provider, credential-lifetime
and delegation policies remain deferred.

## Provider authentication
| Provider | Managed | Independent |
|---|---|---|
| AWS | IAM role + External ID, shared CloudFormation setup | Temporary AWS credentials or workspace-specific IAM role; no permanent keys in V1 |
| GitHub | GitHub App installation, selected repositories | Fine-grained PAT where supported |
| Jira | Shared Atlassian app integration, Forge Remote candidate | Provider-supported delegated OAuth or permitted token integration |
| Confluence | Shared Atlassian app integration, Forge Remote candidate | Provider-supported delegated OAuth or permitted token integration |

Validate Atlassian Cloud distribution, app-system/background token lifecycle and product permissions in M6 proof of concept. Do not collect API tokens where provider terms prohibit it. PAT support is conditional on provider and deployment type. No claim of native per-user entitlement inheritance from shared credentials. Architect for future user-delegated access; V1 shared access requires explicit approved resource scopes.

## Common domain
Connector ownership discriminated union: organisation(organisationId) or workspace(organisationId, workspaceId). Connector includes provider, typed authentication configuration, credential reference, status, capabilities, creator and timestamps. ConnectorInstallation captures upstream installation identity. ConnectorResource uses stable provider IDs, parent relationships and capability metadata. ConnectorWorkspaceShare includes workspace, allowed resources/capabilities/regions, status and revision. Personal credential delegation records owner, allowed principals, scheduled-use consent, expiry and revocation. ResourceGroup is optional logical grouping across connectors; never grants access. Direct bindings specify connector ID, resource IDs and capabilities; support multiple repositories without ResourceGroup.

## Resolution and security
Shared resolver derives principal and workspace from trusted context, checks mode and organisation policy, validates ownership or explicit share, active membership, user/resource/tool grants, upstream scope, credential validity and delegation, then resolves credentials server-side and invokes provider adapter. Default deny; explicit deny precedence; no arbitrary model-supplied credentials, URLs or resource scope expansion. Check on each invocation, ingestion, scheduled run and resume. Resource discovery and counts are filtered. Personal credentials default to creator-only use; explicit consent and policy required for other members or background jobs. Credential owner departure/revocation blocks use. No silent fallback to another credential. Encrypt secrets in the configured server-side secret store; MongoDB stores references and, in MongoDB vault mode, authenticated ciphertext only, with unwrapped master keys outside MongoDB; no secrets in DTOs, model, logs, traces, fixtures or artifacts. Mock/simulated use synthetic credentials only. Audit configuration, shares, delegation, use, failures, mode changes and revocation.

## Knowledge and provenance
Sources remain workspace-owned and distinct from connectors. One connector may support many sources and repositories. Preserve upstream resource IDs and restrictions through snapshots, refinement, publication, chunks, citations, graphs and caches. Imported content cannot bypass source confidentiality. Require explicit approved ingestion/distribution scope; if upstream restrictions cannot be established or refreshed, fail closed for affected content. Revocation invalidates access to derived content and cached results; no automatic declassification.

## UI and migration
Workspace creation exposes mode selector and explains implications. Managed workspace shows only shared eligible resources; independent workspace offers supported local authentication methods. Resource Groups optional in either mode. Mode change is authorised, audited migration: inventory bindings, map stable resources, validate permissions and credential delegation, preview impact, pause affected jobs, atomically activate new bindings/mode, invalidate old credentials/cache, revalidate derived content. Failed migration leaves previous mode intact or safely paused; never silently expand access. Full migration UI later; M2 may reject changes with active bindings and document manual migration.

## Delivery
M2: workspace mode contract, migration/default rules, simulated shared/local GitHub/Jira/Confluence connectors, scoped source selection and shared resolver foundation. No live credentials.
M3: direct agent bindings, simulated AWS connector for both modes, resolver integration.
M4: granular policy, delegation, audit and revocation.
M5: optional Resource Groups, cross-connector showcase, controlled migration UI.
M6: live provider adapters, secret storage, Atlassian feasibility gate and integration tests.
M7: production security, operational validation.

## Current implementation
Both workspace types expose a mode in the shared contract. New workspaces default
to Managed and authorised creators can select Independent. Workspace settings
allow audited mode changes; the in-memory transaction rejects changes while any
workspace-owned connector exists, and rejects local connector creation in Managed
mode. Checkout Knowledge is an explicitly Independent synthetic fixture; the
other seeded workspaces are Managed. State is ephemeral and there is no durable
legacy workspace migration implementation. The organisation restriction is
implemented for existing workspace-owned connectors in both demo runtimes.
The policy and change audit persist with organisation identity, while connector,
installation, share and workspace state remains ephemeral. Existing identity
files without a policy default to allowing Independent connectors.

Organisation owners can create simulated GitHub, Jira and Confluence
connectors, each with a synthetic installation and stable synthetic repository,
project, space, page or page-tree identifiers. They can explicitly share selected resources
with Managed workspaces using the read capability, update shares with optimistic
revision checks and revoke them. Workspace members see only shared resources
for connectors they are authorised to read; organisation administration does
not confer workspace resource access. Managed source selection uses the shared repository, project, space or
Confluence page/page-tree identifier. The synthetic Confluence catalog exposes
stable page IDs and distinct `tree:<page-id>` resources; selecting a page tree
requires an explicit share of that tree resource and does not inherit from a
page-only share. Managed Jira JQL, individual issue and Confluence URL
selections remain rejected because their scope cannot be verified against the
synthetic catalog. No external URL is fetched. Connector and share changes are
audited.

Shared source resolution checks workspace mode, membership, connector grants,
share status, selected resource and read capability. Share changes advance the
access revision and fence in-flight ingestion and refinement. Current source
bindings, original ingestion bindings and snapshot resource IDs are checked
separately, so changing a source cannot bypass a revoked historical scope.
Restoring an explicit share restores access without restarting jobs. The
initiating browser clears source and Refinery caches; other sessions poll.
No live upstream permissions, credentials, secret storage, region scopes, agent
bindings or provider calls are implemented. The simulated resource catalog is
fixed and is not an entitlement claim about any real installation.

## Acceptance
- Managed workspace cannot use local credentials; independent cannot use shared connector; no cross-workspace or cross-organisation leakage.
- Twenty users can reuse one approved organisation installation across explicitly shared workspaces.
- Independent specialised agent can bind one or multiple repos directly without ResourceGroup.
- Personal credential not shared or scheduled without explicit delegation; expiry/revocation fails closed.
- Organisation policy overrides workspace mode and connector permissions.
- Source restrictions survive refinement, publication, retrieval and citation; revocation invalidates access.
- Both modes use same contracts, services, provider ports and policy checks in browser mock and simulated backend.
- No real secrets or external network required before M6.

## M5.9 workspace connector management

Workspace Resource Groups hold exact resource identities and resolve through the current connector and credential services. Published profiles persist the explicit selected resources. A knowledge source retains its exact provider selector.

Every stored group has at most 64 valid, distinct identities keyed by connector, provider, kind, upstream ID and region. Repository writes enforce workspace and organisation ownership and the next revision. When a mapped member meets its exact destination already in the group, the review lists that destination once and reports the number of merged references. Confirmation preserves first-occurrence order and unrelated retained references and advances each changed group by one revision.

An occupied workspace changes mode through an authenticated, expiring assessment. Preparation verifies the destination and computes immutable profile replacements, live source changes and the reviewed group-member action. Confirmation compares current authority, dependency revisions, work state and simulation generation inside the transaction that activates the mode and bindings. Successful recovery reads the attempt and its audit ID. Old consent and original evidence keep their existing identities. [Implementation, diagrams and acceptance evidence](../docs/milestone-5/m5.09-connector-management-extensions.md)

## Secret-provider amendment (2026-12-04)
New deployments default to encrypted MongoDB secret storage after M6.11A.1 acceptance; AWS Secrets Manager remains an optional explicitly configured provider. Exact credential versions pin the actual provider. No plaintext storage, fallback or automatic provider migration. Physical isolation and selected-provider compatibility must pass before live connector actions. Existing connector ownership, share, delegation and governance rules are unchanged.
