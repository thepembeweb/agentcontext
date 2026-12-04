import { z } from "zod";
import { binary,deploymentId,keyId } from "./secret-format";

const ordinal = z.number().int().safe().positive();
const instant = z.number().int().safe().nonnegative();
const approval = z.object({ id: keyId,confirmation: binary(32),provisionedAt: instant,
  state: z.enum(["candidate","active","retained","retired"]) }).strict();
export const vaultConfiguration = z.object({ schemaVersion: z.literal(1),store: z.literal("mongodb"),
  deployment: deploymentId,revision: ordinal,confirmationFormat: z.literal(1),lastRotationAt: instant.nullable(),
  keys: z.array(approval).min(1).max(256) }).strict().refine(v =>
  new Set(v.keys.map(k => k.id)).size === v.keys.length && v.keys.filter(k => k.state === "active").length === 1 &&
  v.keys.filter(k => k.state !== "retired").length <= 16);
export const vaultFenceRecord = z.object({ schemaVersion: z.literal(1),deployment: deploymentId,
  revision: ordinal,sequence: instant }).strict();
export type VaultConfiguration = z.infer<typeof vaultConfiguration>;
