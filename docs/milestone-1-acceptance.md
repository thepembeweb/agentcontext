# Milestone 1 Acceptance: Persistent Organisation Owners

The following criteria supplement the existing Milestone 1 assignment:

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

These criteria cover owner persistence only. Other Milestone 1 verification,
documentation and delivery work remains outstanding.
