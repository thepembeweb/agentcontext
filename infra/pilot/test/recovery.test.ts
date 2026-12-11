import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveryReview, type RecoveryIncident } from "../src/recovery";

const cases = [
  [{ kind: "failed-deployment", lastApprovedRevision: false, schemaCompatible: true }, "hold-capacity-off"],
  [{ kind: "unhealthy-revision", lastApprovedRevision: true, schemaCompatible: true }, "review-image-change-set"],
  [{ kind: "image-rollback", lastApprovedRevision: true, schemaCompatible: false }, "hold-capacity-off"],
  [{ kind: "invalid-configuration" }, "correct-config-and-regenerate-proposal"],
  [{ kind: "migration-interruption", registryVerified: false, recoveryPointVerified: true }, "hold-writes-for-recovery-review"],
  [{ kind: "migration-interruption", registryVerified: true, recoveryPointVerified: false }, "hold-writes-for-recovery-review"],
  [{ kind: "migration-interruption", registryVerified: true, recoveryPointVerified: true }, "review-forward-resumption"],
  [{ kind: "queue-recovery", unknownOutcome: true, authorityCurrent: true, leaseSettled: true }, "reconcile-outcome-without-replay"],
  [{ kind: "queue-recovery", unknownOutcome: false, authorityCurrent: false, leaseSettled: true }, "hold-queue"],
  [{ kind: "queue-recovery", unknownOutcome: false, authorityCurrent: true, leaseSettled: false }, "hold-queue"],
  [{ kind: "queue-recovery", unknownOutcome: false, authorityCurrent: true, leaseSettled: true }, "review-bounded-redrive"],
  [{ kind: "credential-startup-failure" }, "hold-dispatch-and-review-bootstrap"],
  [{ kind: "artifact-recovery", approvedVersionVerified: false }, "hold-artifact-for-recovery-review"],
  [{ kind: "artifact-recovery", approvedVersionVerified: true }, "review-versioned-artifact-restore"],
  [{ kind: "budget-breach" }, "withdraw-ingress-and-stop-capacity"],
  [{ kind: "emergency-stop" }, "withdraw-ingress-and-stop-capacity"]
] as const satisfies readonly (readonly [RecoveryIncident, ReturnType<typeof recoveryReview>])[];

for (const [incident, expected] of cases) {
  test(incident.kind + " leads to " + expected, () => assert.equal(recoveryReview(incident), expected));
}
