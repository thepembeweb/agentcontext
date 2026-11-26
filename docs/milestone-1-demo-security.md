# Milestone 1: Demo Guide and Security Limitations

## Start the demo

Install dependencies and Chromium as described in the [README](../README.md).
Run either `pnpm dev:mock` or, after the one-time interactive
`pnpm auth:bootstrap`, `pnpm dev:simulated`. The bootstrap command prompts for
email, display name and a hidden password; it refuses to overwrite an existing
owner file. Use only synthetic credentials in mock mode.

Mock mode starts without a backend. Sign in as `olivia@example.test` or
`daniel@example.test` with `Synthetic-demo-password-2026!`. Simulated mode
uses the owner email and password supplied during bootstrap; the other seeded
accounts initially use the synthetic fixture password. An existing persistent
account overrides its fixture, so its credentials or status may differ.

The simulated identity path defaults to the current user's
`.agentcontext/bootstrap.json`; `AGENTCONTEXT_BOOTSTRAP_PATH` overrides it.
Keep it outside version control and restrict access. On Windows configure
appropriate ACLs explicitly; POSIX creation modes do not set Windows ACLs.
If a crash leaves a lock, first verify no server owns the file, then explicitly
remove only the stale lock. Do not delete the identity file to resolve a lock.

## Example journey

1. Sign in as the organisation owner. Open **Workspaces**, create a knowledge
   or agent workspace, and select it. The creator becomes its workspace owner.
2. Open **Memberships** and add an existing fixture user, such as
   `alex@example.test`, with the editor role. No new password is displayed.
   Alternatively add a new synthetic email, share its one-time temporary
   password securely, and sign in as that user to replace it.
3. In an agent workspace, an editor can create an agent profile. Switch
   workspaces using the header selector; each workspace has its own agents.
   A viewer may read authorised profiles but is denied agent creation.
4. As an active workspace owner, open **Resource access**, select an existing
   agent and add an allow or deny grant for an active member or workspace role.
   Evaluate access and sign in as the affected member to observe enforcement.
5. As the organisation owner, open **Audit logs** to filter organisation-wide
   events. A workspace owner can inspect events for the selected workspace only.
   Open **Demo environment** to load a scenario or reset its ephemeral
   state. Both actions invalidate sessions. Switch users by signing out and
   signing in normally.

## Scenarios

The organisation owner can load scenarios in **Demo environment**. The first
starts without fixture workspaces; the other six share the seeded organisation
and highlight the indicated journey rather than separate isolated datasets.

| Scenario | How to explore |
|---|---|
| `healthy` | Explore the seeded organisation and workspaces. |
| `new-organisation` | Start with persistent identities and no workspaces. |
| `restricted-user` | Sign in as Taylor and inspect available resources. |
| `suspended-account` | Attempt to sign in as `suspended@example.test`; access is denied. |
| `temporary-password` | Sign in as `temporary@example.test` and replace the fixture password. |
| `cross-workspace-denial` | Sign in as Jordan; restricted workspace access is unavailable. |
| `explicit-resource-denial` | As Daniel, inspect Taylor's deny grant on Lambda Investigator; Taylor cannot read that agent. |

Reset and scenario loading restore ephemeral fixtures and invalidate sessions,
but retain persistent owner-derived accounts and ownership events. In
simulated mode those identities survive a server restart. In browser mock mode
they last only until page reload. A changed or disabled persistent fixture
account may alter a scenario; do not assume resetting restores its credentials.

## Implemented safeguards

- Simulated passwords use salted scrypt (N=32768, r=8, p=3); session and CSRF
  secrets are random and stored as hashes. Login failures are generic, and an
  in-memory per-client and per-account throttle limits attempts.
- Simulated cookies use `SameSite=Strict`, and the session cookie is HTTP-only.
  Secure cookie formatting is selected for HTTPS requests. Mutations validate
  CSRF tokens and origin context. The local server itself runs over HTTP.
- Authentication, shared policy, workspace isolation, explicit denies,
  last-owner safeguards and transaction checks are enforced in services and
  adapters. Audit metadata is allowlisted. Credentials are not user DTOs.
- Local identity files are locked and validated; missing, corrupt or externally
  modified state fails closed. Owner changes persist before in-memory commit.

## Limitations and deferred work

- Browser mock authentication and cookies are simulations, not a security
  boundary. Browser state and synthetic fixture passwords are inspectable.
- The simulated API binds locally and is not production-ready. HTTPS cookie
  formatting was tested, but no live TLS deployment was tested. Proxy,
  production cookie, deployment and operational security require separate
  design and independent security review.
- Sessions, throttling, workspace records and most audit events are in memory;
  throttling is neither distributed nor durable. The local snapshot is not a
  production database or tamper-proof compliance log. File-system atomicity
  and power-loss guarantees depend on the platform.
- Permanent workspace deletion, real email delivery, full multi-tenancy,
  MongoDB adapters, external identity providers, agent execution and knowledge
  functionality are not implemented. Permission identifiers for future
  resources do not imply those features exist.
- Resource operations are serialised per workspace, while identity, permission
  and reset operations remain exclusive. Long-running ingestion and agent
  execution must perform work outside these request scopes and use short,
  fenced state transitions; those workflows are not implemented yet (M1-005).
- Persistent identity bootstrap still couples demo fixture identifiers to the
  runtime; remove this before Milestone 6 (M1-007).
- Six non-empty scenarios share seeded data; scenario-specific datasets are
  deferred to Milestones 2–5 (M1-008).
