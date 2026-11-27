# Organisation connector restriction

## Status
Approved. The organisation restriction is implemented for workspace-owned
connectors in the demo runtimes. Simulated organisation-owned connectors and
explicit resource-scoped shares are also available.

## Decision
An organisation-owner-controlled `allowIndependentConnectors` setting defaults to
true for new and existing organisations. When false, it prevents new Independent
workspaces and mode changes to Independent, and blocks workspace-owned external
connector creation and use. Existing Independent workspaces are not converted.

Affected connectors are shown as policy-blocked. Source synchronization,
ingestion, retries, scheduled execution and connector-derived knowledge access
fail closed. Internal documents and Quick Notes remain governed by their existing
permissions. Existing configuration, snapshots, publications and history are
preserved. Policy changes and direct denials are audited.

Changes invalidate affected credential and protected query caches and fence
in-flight operations. When the setting is restored, current connector status,
credential validity, membership, resource permissions and source restrictions
must be revalidated. Blocked work is not automatically restarted. Both demo
runtimes use shared application enforcement.

Advanced connector restrictions and delegation management remain deferred to M4.
There is no simulated credential cache. The browser making a policy change
clears protected source and Refinery query caches; other open browser sessions
refresh their protected views by polling rather than through server push.
For connectors affected by a restriction, access to existing connector-derived
snapshots also requires the connector to be active after policy relaxation.
Connectors unaffected by a restriction retain the existing disabled-connector
history behavior. This distinction is kept in ephemeral connector state and must
be preserved if connector storage becomes durable.

## Implementation constraints
The setting and its audit event must survive the existing durable organisation
identity store. Existing identity snapshots without the setting are interpreted
as allowing Independent connectors; malformed values must not silently default.
Persist the policy and its audit event together before making the change visible
in memory. A failed persistence operation must leave the previous policy in
effect.

Policy changes must advance the shared access revision atomically. Operations
must validate authorization against that revision at commit and revalidate
before returning protected results. A policy change racing with an in-flight
connector operation must not permit the old decision to commit or return
connector-derived content. Use the existing transaction and execution fences
rather than locking the whole ingestion or Refinery execution.

The restriction applies to connector use, not merely connector administration.
Source resolution must check both current and original source bindings, including
snapshot provenance. Organisation-owned connectors still require explicit
workspace sharing and resource-scoped authorization; the policy does not grant
access to them. Connector metadata may identify an affected connector as
policy-blocked, but must not expose credentials or source-derived content.

Workspace and connector state is currently ephemeral, so there is no persisted
workspace dataset to migrate. When durable workspaces are introduced, migration
must preserve IDs, memberships and bindings, map existing local bindings to
Independent subject to organisation policy, and default empty workspaces to
Managed. This decision does not implement such a migration.
