# Organisation Administration vs Workspace Resource Access

## Status

Accepted for Milestone 1. Shared policy is enforced by the workspace and agent
services through both HTTP transports.

## Decision

Organisation owners may discover workspaces in their organisation and manage
workspace settings and memberships without becoming workspace members. This
administrative authority does not include resource-grant management or access
to agents, knowledge, tools, skills, connectors or executions. Administrative
responses must not expose resource content, payloads or secrets.

An organisation owner can explicitly join a workspace using the membership
operation. The operation must produce an audit event; it must not create
implicit membership. Resource access after joining is controlled by the
assigned workspace role and grants, including explicit denies.

| Scope | Non-member organisation owner | Workspace owner | Editor | Viewer |
|---|---|---|---|---|
| Organisation workspace discovery and creation | Allow | No automatic authority | No automatic authority | No automatic authority |
| Workspace metadata and membership administration | Allow | Allow | Read workspace metadata | Read workspace metadata |
| Resource-grant management | Deny | Allow | Deny | Deny |
| Resource reads | Deny | Allow, subject to grants | Allow, subject to grants | Allow, subject to grants |
| Resource mutations | Deny | Allow, subject to grants | Selected actions, subject to grants | Deny unless explicitly granted |

Organisation owners can read authorised organisation-level audit events;
workspace audit access remains a separate workspace permission. Archived
workspaces allow reads but not mutations. Suspended identities and
cross-organisation requests are denied. A workspace resource grant never
confers membership, crosses an organisation boundary or grants administrative
actions.

```mermaid
flowchart TD
  A[Authenticated identity] --> B{Active account and organisation?}
  B -- No --> D[Deny]
  B -- Yes --> C{Same organisation?}
  C -- No --> D
  C -- Yes --> E{Explicit organisation-owner administration action?}
  E -- Yes --> F[Allow administrative metadata or membership operation]
  E -- No --> G{Active workspace membership?}
  G -- No --> D
  G -- Yes --> H{Workspace and resource scope valid?}
  H -- No --> D
  H -- Yes --> I{Explicit resource deny?}
  I -- Yes --> D
  I -- No --> J{Role or resource allow?}
  J -- Yes --> K[Allow]
  J -- No --> D
```

## Consequences

Workspace discovery is policy-filtered: organisation owners can discover
administrable workspace metadata without becoming resource members. List
responses explicitly classify active membership, administrative authority,
resource eligibility and effective workspace-level permissions. These do not
replace checks on individual resources. The shell labels admin-only
workspaces and does not fetch their protected resources. Membership
changes, including self-membership, are audited. Last-owner protection, audit
redaction, shared transport enforcement and end-to-end tests are implemented.
Workspace audit listing and detail are restricted to an explicitly authorised
workspace; organisation owners retain organisation-wide audit access.
