import { z } from "zod";
import { connectorAuthorityEvidence, type ConnectorGrant, type ConnectorUse, type CredentialAuthority,
  type OrganisationConnectorPolicy } from "@agentcontext/domain";
import { ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import type { Clock } from "@agentcontext/ports";
import { internalId, reference, SecretFailure, type SecretMaterial, type SecretReader, type SecretReference } from "./storage";

export const ActionIdentityDto = z.object({ organisationId: internalId, workspaceId: internalId, sessionId: internalId,
  principalId: internalId, receipt: ToolAttemptReceiptDto, credentialRevision: z.number().int().positive().safe() }).strict();
export type ActionIdentity = z.infer<typeof ActionIdentityDto>;
export interface VerifiedAction {
  credential: CredentialAuthority;
  reference: SecretReference;
  revision: number;
  use: ConnectorUse;
  grants: readonly ConnectorGrant[];
  policy: OrganisationConnectorPolicy;
  validUntil: number;
}
/** Trusted composition re-derives the invocation, target, approval and owner entitlement from current durable records.
 * issue consumes the Tool Gateway dispatch fence. A downstream connector must implement this before it can be enabled. */
export interface ActionAuthority {
  current(identity: ActionIdentity, phase: "resolve" | "issue"): Promise<VerifiedAction | null>;
}
export interface ActionProvider {
  dispatch(identity: ActionIdentity, material: SecretMaterial): Promise<void>;
}
export class ActionBoundary {
  constructor(private readonly authority: ActionAuthority, private readonly reader: SecretReader,
    private readonly provider: ActionProvider, private readonly clock: Clock,
    private readonly observe?: (outcome: "resolution-denied" | "resolution-permitted") => void) {}
  private record(outcome: "resolution-denied" | "resolution-permitted") {
    try { this.observe?.(outcome); } catch { /* Metrics do not control dispatch. */ }
  }
  async execute(input: ActionIdentity): Promise<void> {
    const { decision,value } = await this.authorize(input).catch(error => {
      this.record("resolution-denied");
      throw error;
    });
    const now = this.clock.now().getTime();
    if (!Number.isFinite(now) || !Number.isFinite(decision.validUntil) || !(now < decision.validUntil)) {
      this.record("resolution-denied");
      throw new SecretFailure("access-denied");
    }
    try {
      const dispatched = this.provider.dispatch(decision.identity,value);
      this.record("resolution-permitted");
      await dispatched;
    }
    catch { throw new SecretFailure("unknown-outcome"); }
  }
  private async authorize(input: ActionIdentity) {
    const parsed = ActionIdentityDto.safeParse(input);
    if (!parsed.success) throw new SecretFailure("invalid-request");
    Object.freeze(parsed.data.receipt.fence);
    Object.freeze(parsed.data.receipt);
    const identity = Object.freeze(parsed.data);
    const allowed = (row: VerifiedAction | null) => {
      const now = this.clock.now().getTime();
      if (!row || row.use.purpose === "background" || !row.credential.active ||
        row.reference.organisationId !== identity.organisationId || row.credential.ownership.organisationId !== identity.organisationId ||
        row.revision !== identity.credentialRevision || row.use.credentialVersion !== row.credential.version ||
        !Number.isFinite(now) || !Number.isFinite(row.validUntil) || !(now < row.validUntil) || !connectorAuthorityEvidence(row.credential,row.policy,identity.workspaceId,
          identity.principalId,row.use,row.grants,now)) throw new SecretFailure("access-denied");
      return row;
    };
    const before = structuredClone(allowed(await this.authority.current(identity,"resolve")));
    const ref = reference.parse(before.reference);
    const material = await this.reader.readExact(ref,before.credential.authentication);
    const after = allowed(await this.authority.current(identity,"issue"));
    if (after.reference.store !== ref.store || after.reference.versionId !== ref.versionId || after.reference.credentialId !== ref.credentialId ||
      after.credential.connectorId !== before.credential.connectorId || after.credential.authentication !== material.authentication ||
      after.use.providerResourceId !== before.use.providerResourceId || after.use.capability !== before.use.capability ||
      after.use.region !== before.use.region || after.use.purpose !== before.use.purpose ||
      (material.authentication === "temporary-session" && this.clock.now().getTime() >= material.expiresAt)) throw new SecretFailure("access-denied");
    const decision = Object.freeze({ identity,reference: Object.freeze(ref),revision: after.revision,
      use: Object.freeze({ ...after.use }),validUntil: Math.min(after.validUntil,after.credential.expiresAt ?? Infinity,
        material.authentication === "temporary-session" ? material.expiresAt : Infinity) });
    return { decision,value: material };
  }
}
