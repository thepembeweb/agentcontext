# Milestone 1: IAM and Platform Shell

## Status and scope

This is the implementation specification, IAM architecture RFC and product
requirements record for the current Milestone 1 work. It describes the local
demo implementation, not a production deployment. Final approval remains
outstanding.

The product supports one organisation, multiple knowledge and agent workspaces,
local accounts and sessions, owner-managed provisioning, workspace membership,
resource grants and audit inspection. The React shell provides the three
pillars and labels future features as planned. No public registration, hosted
identity provider, cloud infrastructure or MongoDB adapter is implemented.
Agent execution and full knowledge capabilities are deferred.

## Architecture and requirements

- Zod and ts-rest are the canonical DTO and route contracts. The
  [generated OpenAPI](../packages/contracts/openapi.json) is derived from them.
  [Contract parity](./contract-parity.md) records the current operation inventory.
- React and TanStack Query use one typed client. MSW and Fastify dispatch to
  the same transport executor, application services and policy. Asynchronous
  ports separate identity, credentials, sessions, workspaces, membership,
  grants, audit, clocks and token generation from adapters.
- Simulated mode uses server-side opaque sessions and scrypt. Browser mock mode
  uses page-local state and browser-compatible synthetic credentials; it is not
  a security boundary. Production mode is unavailable.
- A workspace is created with an initial owner and can be listed, updated and
  archived. Archived workspace reads remain possible; writes are denied.
  Permanent deletion is not implemented.
- Organisation owners manage organisation users and may administer workspace
  metadata and memberships without joining. An explicit active membership is
  still required for resource access and grant management; see
  [ADR 002](./adr/002-organisation-administration.md).
- Only an authorised owner can invite or add members. Existing accounts keep
  their credentials. Newly provisioned accounts receive a temporary password
  once and must change it before accessing workspace resources. Account role,
  status and credential changes revoke affected sessions.
- A user may update their own display name. Organisation owners can update
  users, revoke sessions and reset eligible credentials. At least one usable
  durable organisation owner and one usable owner per active workspace must
  remain, subject to the safeguards in [ADR 003](./adr/003-organisation-identity-persistence.md).
- An in-memory policy revision is checked when committing authorised writes.
  Workspace creation and member provisioning commit their related records and
  audit events together. Durable owner updates persist before their in-memory
  commit. Future adapters must preserve the corresponding atomic invariants.
- Audit events include correlation IDs and allowlisted metadata; passwords,
  credential hashes and session secrets are excluded. Audit is not a durable
  compliance log.
- Workspace listings include active membership role, administrative access,
  resource-access eligibility and effective workspace-level permissions.
  These permissions are not resource-grant decisions: every individual
  resource still requires its own check.
- Organisation owners can inspect organisation-wide audit. Workspace owners
  can list and retrieve only events explicitly scoped to their authorised
  workspace. Both list and detail scope checks are enforced by the service.

## Authentication sequence

```mermaid
sequenceDiagram
  actor User
  participant UI as React client
  participant HTTP as MSW or Fastify
  participant Auth as Authentication service
  participant Store as Identity and session adapters
  User->>UI: Enter email and password
  UI->>HTTP: POST /api/v1/auth/login
  HTTP->>Auth: Validated input and client context
  Auth->>Store: Throttle and find account
  Auth->>Auth: Verify password and account eligibility
  alt Invalid or throttled
    Auth-->>HTTP: Generic failure or rate limit
    HTTP-->>UI: Error response
  else Valid
    Auth->>Store: Atomically record login, rotate supplied prior session, create session
    Auth->>Store: Append login audit event
    Auth-->>HTTP: User, CSRF token and session secret
    HTTP-->>UI: Session cookie and response
  end
  UI->>HTTP: Authenticated request (CSRF token for mutations)
  HTTP->>Auth: Validate session, account and CSRF where required
  Auth->>Store: Update session activity
```

In simulated mode only the session cookie is HTTP-only. Sessions expire after
eight hours, are revoked on logout or sensitive identity changes, and are
rotated on login when a previous session is supplied, and on password change.
The login timestamp for a persistent
account is also persisted. Password change requires the current password and
rotates all prior sessions. See [security limitations](./milestone-1-demo-security.md).

## Provisioning sequence

```mermaid
sequenceDiagram
  actor Owner
  participant UI as React client
  participant Service as Workspace service
  participant Policy as Authorisation
  participant Store as Identity transaction
  Owner->>UI: Enter email and workspace role
  UI->>Service: Add member
  Service->>Policy: Require membership invite permission
  Service->>Store: Find normalized email
  alt Existing account
    Service->>Store: Atomically add membership and audit
    Store-->>UI: Membership and user; no password
  else New account
    Service->>Service: Generate temporary password and hash
    Service->>Store: Atomically create account, membership and audit
    Store-->>UI: Membership, user and one-time temporary password
    UI-->>Owner: Display password once
  end
```

The recipient signs in normally and must replace a temporary password. Failed
or stale authorised writes do not partially provision a new account. No email
delivery mechanism is implemented.

## Role permission matrix

The matrix lists baseline workspace-role permissions; it does not imply that
every action has an implemented feature. Matching resource denies override
baseline allows. Applicable resource allows may extend resource permissions,
but cannot grant administrative permissions or bypass membership.

| Action | Owner | Editor | Viewer |
|---|:---:|:---:|:---:|
| `workspace:read` | Yes | Yes | Yes |
| `workspace:update`, `workspace:archive` | Yes | No | No |
| `membership:read`, `membership:invite`, `membership:update`, `membership:remove` | Yes | No | No |
| `permission:manage`, `audit:read` | Yes | No | No |
| `agent:read`, `agent:create`, `agent:update`, `agent:execute` | Yes | Yes | Read only |
| `agent:delete` | Yes | No | No |
| `knowledge:read`, `knowledge:create`, `knowledge:update` | Yes | Yes | Read only |
| `knowledge:publish`, `knowledge:delete` | Yes | No | No |
| `skill:read`, `skill:update` | Yes | Yes | Read only |
| `tool:read`, `tool:execute` | Yes | Yes | Read only |
| `connector:read` | Yes | Yes | Yes |
| `connector:update` | Yes | No | No |

Organisation owners have organisation-wide workspace discovery/creation,
user administration and organisation audit access. Active users can update
their own display name. Workspace roles alone confer no organisation-wide
administration. The `agent:execute`, knowledge, skill, tool and connector
permissions are extension points, not proof of working execution or knowledge
services.

## Resource grant model and evaluation

Grants identify a workspace, resource type and ID, a user or workspace-role
subject, an action set, allow/deny effect and optional expiry. Only existing
agents can currently be targeted through the API. Grant management and
evaluation require `permission:manage`, normally an active workspace owner.
User subjects must have active membership in that workspace. Grants cannot
grant `agent:create`, membership or other administrative actions.

```mermaid
flowchart TD
  A[Authenticated user and requested action] --> B{Active user and organisation; password changed?}
  B -- No --> D[Deny]
  B -- Yes --> C{Organisation, workspace, resource and clock valid?}
  C -- No --> D
  C -- Yes --> E{Archived mutation?}
  E -- Yes --> D
  E -- No --> F{Permitted organisation-owner workspace administration?}
  F -- Yes --> AL[Allow administration]
  F -- No --> G{Active membership and correct workspace type?}
  G -- No --> D
  G -- Yes --> H{Invalid matching grant expiry?}
  H -- Yes --> D
  H -- No --> I{Active matching deny?}
  I -- Yes --> D
  I -- No --> J{Role permission or active matching allow?}
  J -- Yes --> AL2[Allow resource action]
  J -- No --> D
```

Only grants matching workspace, resource, action and user or role apply.
Expired grants are ignored; malformed matching expiry fails closed.
Organisation permissions are evaluated separately. Removed memberships can
be reactivated with the same ID; existing grants remain and can apply again.
Resource-list and direct-read entry points first enforce identity, membership,
workspace type and isolation without requiring the baseline role action;
each resource then receives the full action-and-grant decision.
See the [logical data model](./milestone-1-data-model.md) for proposed durable
storage and [ADR 002](./adr/002-organisation-administration.md) for the
organisation/workspace boundary.

## Permission-denial audit policy

Direct access attempts use `require`, which records a `permission:deny` event
with actor, safe workspace scope, permission, reason and request ID before
returning a denial. List filtering uses the non-auditing `evaluate` operation
for each candidate; excluding ordinary inaccessible results does not create
one event per item. An authorised administrator's permission preview also uses
`evaluate` and does not present the hypothetical subject's denial as an
actual attempt. Denied attempts to perform the preview itself are audited.
Future permission-aware retrieval should preserve this split: audit the direct
request and its actual denial, filter candidates without per-document denial
events, and separately design aggregate telemetry without recording content.

## Frontend session isolation

Each authenticated identity uses its own query client and API client. On
session invalidation, login, logout, password rotation, reset or scenario
change, the old client is aborted and its query cache discarded before a new
realm loads the current user. A 401 from an incorrect current password is
distinguished from a revoked session by rechecking the current-user endpoint.
Controls use the workspace-level permissions returned by the backend, but the
backend remains the security boundary. Requests already committed by a server
cannot be undone by browser cancellation.
