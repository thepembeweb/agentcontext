import { z } from "zod";
import { mongoReference } from "@agentcontext/credential-management";
import { authenticationCategories } from "@agentcontext/domain";

export const keyId = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
export const deploymentId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
export function binary(min: number, max = min) {
  return z.string().min(Math.ceil(min * 4 / 3)).max(Math.ceil(max * 4 / 3)).refine(value => {
    if (value.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/u.test(value)) return false;
    const bytes = Buffer.from(value,"base64url");
    return bytes.length >= min && bytes.length <= max && bytes.toString("base64url") === value;
  });
}
const sealed = z.object({ nonce: binary(12), tag: binary(16), ciphertext: binary(1,32768) }).strict();
export const envelope = mongoReference.extend({
  deployment: deploymentId, authentication: z.enum(authenticationCategories), algorithm: z.literal("AES-256-GCM"),
  format: z.literal(1), payload: sealed, wrapped: sealed.extend({ ciphertext: binary(32) }),
  kekId: keyId, wrappingRevision: z.number().int().positive().safe(),
  createdAt: z.number().int().nonnegative().safe(), retired: z.boolean()
});
export const tombstone = mongoReference.extend({ deployment: deploymentId,retired: z.literal(true),removed: z.literal(true) });
export const materialRecord = z.union([envelope,tombstone]);
export type Envelope = z.infer<typeof envelope>;
export const materialView = "secret_material_metadata";
export const metadataProjection = { _id: 0,schemaVersion: 1,store: 1,organisationId: 1,credentialId: 1,versionId: 1,
  deployment: 1,retired: 1 } as const;
export const metadataPipeline = [{ $project: metadataProjection }];
