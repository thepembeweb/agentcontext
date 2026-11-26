# Organisation Identity Persistence

## Status

Accepted for Milestone 1 simulated and browser demo modes.

## Decision

The bootstrap owner is the first organisation owner, not a permanently
privileged identity. The simulated server stores the organisation, every
promoted organisation owner's account and credential hash, and ownership audit
events in one local identity file behind an asynchronous repository port.
Once persisted, an account remains persisted after demotion, suspension or
disabling. Password changes, credential resets and profile changes for such
accounts update the same snapshot. Successful logins atomically persist their
last-login timestamp before a new session is created; failed writes leave
the previous session and account unchanged.

The transaction boundary serializes security-relevant in-memory writes. A
promotion or update validates the authorisation revision, account snapshot,
active owner safeguards and session effects, persists the new snapshot, then
commits the in-memory changes. A failed persistence operation does not
commit the update or report success. At least one active, usable persistent
organisation owner must remain; an ephemeral owner does not satisfy this rule.
Security-sensitive changes revoke affected sessions.

The file adapter validates snapshots and credential formats, uses an exclusive
lock for the lifetime of the server, flushes a new file before atomic
replacement, and rejects external changes. Legacy bootstrap files are read
without modification and upgraded on the first successful identity update.
The initial bootstrap and subsequent role or status changes are included in
ownership audit history without credentials. A missing or invalid file is an
error, not a request to create a replacement owner.

Demo reset and scenario loading restore ephemeral fixtures and invalidate
sessions, but retain persistent accounts and ownership events. If a restored
workspace's fixture owner is not usable, an active persistent owner is assigned
as its initial owner. Fixture accounts never replace persistent accounts.
Browser mock mode uses the same transaction and reset rules with page-local
memory instead of a file; a browser reload loses that memory.

## Consequences

- Simulated mode requires an explicit bootstrap before first startup. The
  identity file contains password hashes and must remain outside source control.
- Only one server can own a file. An unclean process termination may leave a
  lock that requires operator investigation and explicit removal.
- File permissions use restrictive POSIX creation modes where supported;
  operators must configure appropriate Windows ACLs separately. This local
  adapter is not a production database or durable compliance audit store.
- Workspaces, memberships, ordinary demo accounts, grants, sessions and
  non-ownership audit events remain ephemeral. An organisation owner who has
  become persistent stays persistent even after losing that role.
- Last-login timestamps persist for persistent accounts. Session activity
  timestamps are in memory and disappear when sessions are reset or the server
  restarts.
- Atomic rename and file flushing protect normal replacement failures; storage
  hardware and filesystem power-loss guarantees are platform-dependent.
- No factory-reset command is provided. Deleting persistent identity data is
  an explicit operator action, not part of demo reset.
