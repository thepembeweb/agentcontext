# Milestone 1 Acceptance Checklist

## Platform, IAM and governance

- [x] Three-pillar navigation and workspace shell distinguish implemented
  features from planned functionality.
- [x] Shared Zod contracts, typed client, application services and policies
  support browser mock and local simulated transports.
- [x] Organisation owners manage users and workspaces; workspace owners manage
  members, grants and workspace-scoped audit without organisation-wide access.
- [x] Workspace discovery distinguishes active membership and admin-only
  access; admin-only views do not request protected agent resources.
- [x] Resource checks enforce organisation and workspace isolation, active
  membership, role baseline, explicit allows and deny precedence.
- [x] Direct permission denials are audited; filtering and authorised
  hypothetical previews do not generate per-resource denial events.
- [x] Session invalidation clears protected query state and isolates or cancels
  outstanding requests; workspace actions reflect effective permissions.
- [x] Simulated authentication uses hashed opaque sessions, CSRF protection,
  password hashing, throttling and explicit bootstrap; mock credentials are
  synthetic and browser mock is not a security boundary.
- [x] Shared contract, policy, security and browser tests cover owner, editor,
  viewer, cross-workspace denial, audit scoping and both modes.
- [x] The implementation revision passed GitHub Actions on Linux and Windows;
  see [test evidence](./milestone-1-test-evidence.md) for its commit and run.
- [ ] Independent final approval is granted; no merge is implied.

## Persistent organisation owners

- [x] A bootstrap owner is created explicitly and can update their profile and
  password without restoring old values after restart.
- [x] Promotion persists the account, credential hash and organisation role.
  Later profile, credential, role and status changes remain persistent.
- [x] The final usable persistent organisation owner cannot be removed,
  demoted, suspended or disabled; ephemeral owners do not satisfy the rule.
- [x] Ownership changes are serialized and a failed persistent write does not
  partially change in-memory accounts or report success.
- [x] Demo reset preserves persistent identities and ownership audit history,
  restores ephemeral fixtures and invalidates sessions.
- [x] Restart preserves ownership and credentials; audit events exclude
  passwords, password hashes and session secrets.
- [x] Corrupt, missing, externally modified or locked identity state fails
  closed. Only one simulated server can use an identity file at a time.
- [x] Browser mock mode applies the same ownership and reset invariants using
  page-local memory, without claiming server-side durability.

## Evidence and outstanding limitations

See [local test evidence](./milestone-1-test-evidence.md),
[contract parity](./contract-parity.md), [IAM design](./milestone-1-iam.md)
and [demo security limitations](./milestone-1-demo-security.md). The
[pull request checks](https://github.com/thepembeweb/agentcontext/pull/2/checks)
identify the commit and hosted run for the current revision. Final approval,
live TLS validation and production-readiness assessment are not claimed.

Synthetic mock-mode screenshots:
[admin-only workspaces](./screenshots/m1-admin-workspaces.png),
[resource grants](./screenshots/m1-resource-access.png), and
[workspace audit](./screenshots/m1-workspace-audit.png).
