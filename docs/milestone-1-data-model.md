# Milestone 1: Logical Identity and Governance Data Model

## Status

This is a **proposed** MongoDB collection design for a future adapter. No
MongoDB connection, collections, indexes, TTL policy or production retention
periods are implemented. The current representation is in-memory maps, with
the limited local owner snapshot described in
[ADR 003](./adr/003-organisation-identity-persistence.md). The domain types
are in `packages/domain/src/identity.ts`; public DTO validation is in
`packages/contracts/src/identity.ts`. Private credentials and session hashes
are not public user DTO fields.

All fields below are required unless marked nullable. API timestamps are ISO
strings; a future MongoDB adapter should store query/TTL timestamps as BSON
dates and convert at the boundary. Access is mediated by application services,
not by exposing collections directly.

## Relationships

```mermaid
erDiagram
  ORGANISATION ||--o{ USER : contains
  ORGANISATION ||--o{ WORKSPACE : contains
  USER ||--|| USER_CREDENTIAL : has
  USER ||--o{ SESSION : has
  USER ||--o{ WORKSPACE_MEMBERSHIP : holds
  WORKSPACE ||--o{ WORKSPACE_MEMBERSHIP : contains
  WORKSPACE ||--o{ RESOURCE_GRANT : scopes
  ORGANISATION ||--o{ AUDIT_EVENT : scopes
  WORKSPACE o|--o{ AUDIT_EVENT : scopes
```

`WorkspaceMembership` owns the workspace role and status, not the user. A
user can belong to several workspaces with different roles; removed membership
records are retained and may be reactivated. A grant subject is a user or a
workspace role, and its resource is identified by type and ID. `createdBy`
and audit actor IDs reference users where applicable. Audit events may lack a
workspace, actor or resource ID.

## Collection fields

| Collection | Fields and relationships | Sensitive data / current in-memory representation |
|---|---|---|
| `organisations` | `id`, `name`, `slug`, `status`, `createdAt`, `updatedAt` | Organisation metadata; `organisations` map. |
| `users` | `id`, `organisationId`, `organisationRole`, `email`, `displayName`, `status`, `mustChangePassword`, `createdAt`, `updatedAt`, nullable `lastLoginAt` | Email and profile are personal data. User and credential currently share an `accounts` record; `emails` maps normalized email to ID. |
| `userCredentials` | `userId`, `passwordHash`, `passwordChangedAt`, `credentialVersion` | Password hash is sensitive and never returned in user DTOs; currently stored in the `accounts` record. |
| `sessions` | `id`, `userId`, `secretHash`, `csrfSecretHash`, `credentialVersion`, `createdAt`, `expiresAt`, `lastActivityAt`, nullable `revokedAt` | Token hashes and activity are sensitive; `sessions` map. Raw session and CSRF tokens are not stored in the repository. |
| `workspaces` | `id`, `organisationId`, `name`, `description`, `type`, `status`, `createdBy`, `createdAt`, `updatedAt` | Workspace metadata may be sensitive; `workspaces` map. |
| `workspaceMemberships` | `id`, `workspaceId`, `userId`, `role`, `status`, `createdBy`, `createdAt`, `updatedAt` | Reveals access relationships; `memberships` map. |
| `resourceGrants` | `id`, `workspaceId`, `resourceType`, `resourceId`, `subjectType`, `subjectId`, `actions`, `effect`, `createdBy`, `createdAt`, nullable `expiresAt` | Reveals access policy; `grants` map. |
| `auditEvents` | `id`, `organisationId`, nullable `workspaceId`, nullable `actorId`, `action`, `resourceType`, nullable `resourceId`, `outcome`, `requestId`, `timestamp`, `metadata` | Activity and identifiers may be sensitive; allowlisted metadata excludes secrets. `auditEvents` map; only ownership events are in the local snapshot. |

Organisation IDs also provide the logical scope for workspace, membership,
grant and audit access. If a future adapter denormalizes organisation IDs into
child documents, it must maintain their consistency transactionally.

## Proposed indexes and access patterns

These are design requirements to validate against the eventual adapter and
query workload, not indexes present today.

| Collection | Proposed unique indexes | Proposed query indexes / usage |
|---|---|---|
| `organisations` | `id`; `slug` | Look up by ID or slug. |
| `users` | `id`; globally normalized `email` | `organisationId`, optionally with status; find by normalized email for login and list by organisation. |
| `userCredentials` | `userId` | Point-read by user ID; update with expected `credentialVersion`. |
| `sessions` | `id`; `secretHash` | `userId` plus `revokedAt` for revocation; TTL on BSON `expiresAt`. Always enforce expiry in the application because TTL deletion is asynchronous. |
| `workspaces` | `id`; `(organisationId, normalizedName)` | `organisationId` and status for listing. Name uniqueness is case-insensitive within an organisation, including archived records. |
| `workspaceMemberships` | `id`; `(workspaceId, userId)` including removed records | `(workspaceId, status)` and `(userId, status)` for workspace membership and discovery. |
| `resourceGrants` | `id`; `(workspaceId, resourceType, resourceId, subjectType, subjectId, effect, actionSetKey)` | `(workspaceId, resourceType, resourceId)` and subject fields for scoped policy evaluation. `actionSetKey` is a proposed scalar derived from sorted unique actions, not a public field; expiry is not part of current duplicate identity. |
| `auditEvents` | `id` | `(organisationId, timestamp)` and optional workspace/action with timestamp for filtering and pagination. |

Unique constraints must be atomic, including normalized-email creation,
workspace names, membership reactivation and concurrent grant insertion.
Workspace creation must atomically create the owner membership and audit;
provisioning must atomically create the account, membership and audit.
Credential/session rotation, last-owner safeguards and policy revision checks
also require storage-level atomicity. A future adapter must define transaction
and retry behavior before implementation.

## Ownership and retention

Organisation user administration is owned by organisation owners; workspace
metadata and membership are managed by organisation or workspace owners as
defined in [ADR 002](./adr/002-organisation-administration.md). Resource
grants require workspace `permission:manage`. Users may update their own
display name. Credentials and sessions are managed only through authentication
and authorised account workflows. Audit events are append-only from the
application perspective.

No production retention periods have been chosen. Future design must decide
retention, deletion, backup, access control and legal requirements for profile,
membership, grant and audit records. Expired and revoked sessions should be
removed according to a reviewed session-retention policy; TTL must not replace
revocation or expiry checks. Audit retention and tamper resistance require
separate production design. The demo currently loses ordinary users, sessions,
workspaces, memberships, grants and non-ownership audit on reset or restart;
browser mock state also disappears on page reload.
