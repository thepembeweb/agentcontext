import { createHmac, timingSafeEqual } from "node:crypto";
import { sameConnectorTarget, type ConnectorTarget } from "@agentcontext/domain";
import { fingerprint, type Row } from "./schema";
import { fail } from "./errors";

type Setup = Row<"aws_connector_setups">;
type Operation = Row<"connector_credential_operations">;
type Enrollment = NonNullable<Operation["awsEnrollment"]>;
export function awsEnrollmentApproval(key: Uint8Array, setup: Setup, operation: Operation, enrollment: Omit<Enrollment,"approval">) {
  return createHmac("sha256",key).update(fingerprint(["aws-enrollment-v1",setup.organisationId,setup.id,
    setup.originId,setup.replaces ?? null,setup.ref,setup.data.expectedRoleArn,operation.command,operation.proof,operation.setupVerification,enrollment])).digest("hex");
}

export function awsEnrollmentDigest(setup: Setup, operation: Operation) {
  return fingerprint(["aws-acceptance-enrollment-v1",setup.organisationId,setup.id,setup.originId,
    setup.replaces ?? null,setup.ref,setup.data.expectedRoleArn,operation.command,operation.proof,operation.setupVerification,operation.awsEnrollment]);
}

/** Validated independently by workers holding the accepted material admission key. */
export function currentAwsEnrollment(key: Uint8Array | undefined, setup: Setup, operation: Operation, approvedDigest?: string) {
  const record = operation.awsEnrollment;
  const evidence = operation.setupVerification;
  if ((!key && !approvedDigest) || !record || !evidence || setup.data.status !== "pending_setup" ||
    setup.data.progress !== "awaiting_verification" || setup.issuedConfigurationRevision !== record.configurationRevision ||
    setup.data.configurationRevision !== record.configurationRevision || setup.data.accessRevision !== record.accessRevision ||
    setup.trustedPrincipal !== record.workloadPrincipal || evidence.attemptId !== record.attemptId ||
    !includesAwsTargets(evidence.targets,record.desired) || fingerprint(operation.ref) !== fingerprint(setup.ref) || fingerprint(operation.command) !== fingerprint(setup.command)) fail("not_found");
  const { approval,...binding } = record;
  if (key && !timingSafeEqual(Buffer.from(approval,"hex"),
    Buffer.from(awsEnrollmentApproval(key,setup,operation,binding),"hex"))) fail("not_found");
  // Only a separately provisioned enrollment receipt can authorize metadata-only validation.
  if (approvedDigest && awsEnrollmentDigest(setup,operation) !== approvedDigest) fail("not_found");
  return { ...binding,accountId: setup.data.accountId,roleName: setup.data.expectedRoleName,
    roleArn: setup.data.expectedRoleArn,region: setup.data.stackRegion,targets: binding.desired };
}
export function projectedAwsTargets(projection: Row<"connector_activations">) {
  return projection.resources.filter(r => r.member.provider === "aws").flatMap(r => r.capabilities.map(capability =>
    ({ providerResourceId: r.member.providerResourceId,region: r.member.region,capability })));
}

export function includesAwsTargets(coverage: readonly ConnectorTarget[],
  selected: readonly ConnectorTarget[]) {
  return selected.every(t => coverage.some(verified => sameConnectorTarget(t,verified)));
}
