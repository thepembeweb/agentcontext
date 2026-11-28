import type { VersionedReference } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, CompositionRepository } from "@agentcontext/ports";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import { InvalidCompositionError } from "./agent-composition";
import type { RequestActor } from "./workspaces";

/** Intersect the existing operation proof with access to every immutable instruction source. */
export async function withSkillReadProof(
  base: AuthorisationWriteProof,
  iam: AuthorisationService,
  catalog: CompositionRepository,
  actor: RequestActor,
  workspaceId: string,
  skills: readonly VersionedReference[]
) {
  let proof = base;
  for (const ref of skills) {
    const skill = await catalog.findSkill(ref);
    if (skill && (skill.id !== ref.id || skill.version !== ref.version)) {
      throw new InvalidCompositionError([
        { code: "incompatible", path: ["skills"], message: "The catalog returned a different pinned skill." }
      ]);
    }
    if (
      !skill ||
      skill.status !== "active" ||
      catalog.skillAvailable?.(ref) === false ||
      skill.scope.organisationId !== actor.organisationId ||
      (skill.scope.type !== "organisation" && skill.scope.workspaceId !== workspaceId) ||
      (skill.scope.type === "user" && skill.scope.ownerId !== actor.principalId)
    ) {
      throw new AuthorisationDeniedError({ allowed: false, reasonCode: "RESOURCE_UNAVAILABLE", policyVersion: "m1-v1" });
    }
    const read = await iam.requireForWrite({
      ...actor,
      workspaceId,
      action: "skill:read",
      resource: { type: "skill", id: ref.id, workspaceId }
    });
    if (base.revision !== read.revision) throw new AuthorisationStateChangedError();
    proof = {
      revision: base.revision,
      evaluatedAt: Math.max(proof.evaluatedAt, read.evaluatedAt),
      validUntil:
        proof.validUntil === null
          ? read.validUntil
          : read.validUntil === null
            ? proof.validUntil
            : Math.min(proof.validUntil, read.validUntil)
    };
  }
  return proof;
}
