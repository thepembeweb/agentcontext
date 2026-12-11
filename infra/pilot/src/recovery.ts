// Offline tabletop decisions. An operator uses the existing reviewed procedures for any real change.
export type RecoveryIncident =
  | { kind: "failed-deployment" | "unhealthy-revision" | "image-rollback";
      lastApprovedRevision: boolean; schemaCompatible: boolean }
  | { kind: "invalid-configuration" }
  | { kind: "migration-interruption"; registryVerified: boolean; recoveryPointVerified: boolean }
  | { kind: "queue-recovery"; unknownOutcome: boolean; authorityCurrent: boolean; leaseSettled: boolean }
  | { kind: "credential-startup-failure" }
  | { kind: "artifact-recovery"; approvedVersionVerified: boolean }
  | { kind: "budget-breach" | "emergency-stop" };

export function recoveryReview(incident: RecoveryIncident) {
  switch (incident.kind) {
    case "failed-deployment":
    case "unhealthy-revision":
    case "image-rollback":
      return incident.lastApprovedRevision && incident.schemaCompatible ? "review-image-change-set" : "hold-capacity-off";
    case "invalid-configuration":
      return "correct-config-and-regenerate-proposal";
    case "migration-interruption":
      return incident.registryVerified && incident.recoveryPointVerified ? "review-forward-resumption" : "hold-writes-for-recovery-review";
    case "queue-recovery":
      if (incident.unknownOutcome) return "reconcile-outcome-without-replay";
      return incident.authorityCurrent && incident.leaseSettled ? "review-bounded-redrive" : "hold-queue";
    case "credential-startup-failure":
      return "hold-dispatch-and-review-bootstrap";
    case "artifact-recovery":
      return incident.approvedVersionVerified ? "review-versioned-artifact-restore" : "hold-artifact-for-recovery-review";
    case "budget-breach":
    case "emergency-stop":
      return "withdraw-ingress-and-stop-capacity";
  }
}
