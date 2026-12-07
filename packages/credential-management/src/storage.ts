import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { authenticationCategories, governanceProviders } from "@agentcontext/domain";

export const internalId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
export const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const instant = z.number().int().nonnegative().safe();
export const credentialBinding = z.object({
  organisationId: internalId, connectorId: internalId, originId: internalId,
  workspaceId: internalId.nullable(), ownerId: internalId.nullable(),
  provider: z.enum(governanceProviders), authentication: z.enum(authenticationCategories)
}).strict();
export type CredentialBinding = z.infer<typeof credentialBinding>;
export const storageCommand = z.object({
  operationId: internalId, connectorId: internalId, expectedRevision: z.number().int().nonnegative().safe(),
  expiresAt: instant.nullable()
}).strict();
export type StorageCommand = z.infer<typeof storageCommand>;
export const storageProvider = z.enum(["mongodb","aws-secrets-manager"]);
export type StorageProvider = z.infer<typeof storageProvider>;
export function configuredProvider(value: unknown): StorageProvider {
  const result = storageProvider.default("mongodb").safeParse(value);
  if (!result.success) throw new SecretFailure("invalid-configuration");
  return result.data;
}
export function storeFor(provider: StorageProvider) {
  return storageProvider.parse(provider) === "mongodb" ? "mongodb" : "secrets-manager";
}
export const awsReference = z.object({
  schemaVersion: z.literal(1), store: z.literal("secrets-manager"), organisationId: internalId,
  credentialId: digest, versionId: digest
}).strict();
export const mongoReference = awsReference.extend({ store: z.literal("mongodb") });
export const reference = z.discriminatedUnion("store",[awsReference,mongoReference]);
export type SecretReference = z.infer<typeof reference>;
const protectedString = z.string().min(1).max(16384);
const role = { externalId: protectedString };
export const materialSchema = z.discriminatedUnion("authentication", [
  z.object({ authentication: z.literal("managed-role"), ...role }).strict(),
  z.object({ authentication: z.literal("workspace-role"), ...role }).strict(),
  z.object({ authentication: z.literal("temporary-session"), accessKeyId: z.string().regex(/^ASIA[A-Z0-9]{16}$/u),
    secretAccessKey: protectedString, sessionToken: protectedString, expiresAt: instant }).strict(),
  z.object({ authentication: z.literal("github-installation"), privateKey: protectedString }).strict(),
  z.object({ authentication: z.literal("github-fine-grained-token"), token: protectedString }).strict(),
  z.object({ authentication: z.literal("atlassian-integration"), apiToken: protectedString }).strict(),
  z.object({ authentication: z.literal("atlassian-delegated-oauth"), refreshToken: protectedString, clientSecret: protectedString }).strict()
]);
/** New Atlassian grants resolve the application secret from protected deployment configuration. */
export const atlassianRefreshMaterial = z.object({
  authentication: z.literal("atlassian-delegated-oauth"),
  grantVersion: z.literal(2),
  refreshToken: protectedString
}).strict();
export type AtlassianRefreshMaterial = z.infer<typeof atlassianRefreshMaterial>;
export type SecretMaterial = z.infer<typeof materialSchema> | AtlassianRefreshMaterial;
const protectedMaterial = z.union([materialSchema, atlassianRefreshMaterial]);
export function validateMaterial(input: unknown): SecretMaterial {
  const parsed = protectedMaterial.safeParse(input);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 32768) throw new SecretFailure("invalid-request");
  return parsed.data;
}
function hash(parts: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export function awsVerificationSession(attemptId: string) {
  return "acv-"+createHash("sha256").update(internalId.parse(attemptId)).digest("hex").slice(0,32);
}
export function credentialIdentity(binding: CredentialBinding) {
  return hash(["credential-v1",binding.organisationId,binding.workspaceId,binding.connectorId,binding.originId]);
}
export function versionReference(binding: CredentialBinding, operationId: string, provider: StorageProvider = "aws-secrets-manager"): SecretReference {
  const credentialId = credentialIdentity(binding);
  return reference.parse({ schemaVersion: 1, store: storeFor(provider), organisationId: binding.organisationId,
    credentialId, versionId: hash(["version-v1",credentialId, internalId.parse(operationId)]) });
}
/** Deployment-managed, durable HMAC key. Receipts are internal and cannot serve as offline guessing oracles without it. */
export function resubmissionProof(key: Uint8Array, ref: SecretReference, material: SecretMaterial) {
  if (key.byteLength !== 32) throw new SecretFailure("invalid-configuration");
  return createHmac("sha256",key).update(JSON.stringify([ref.versionId,validateMaterial(material)])).digest("hex");
}
export function matchesResubmissionProof(key: Uint8Array, ref: SecretReference, material: SecretMaterial, expected: string) {
  return digest.safeParse(expected).success &&
    timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(resubmissionProof(key,ref,material),"hex"));
}
export const failureCodes = ["provider-mismatch","missing-secret","missing-version","access-denied","kms-denied","invalid-configuration",
  "invalid-request","throttled","timeout","unavailable","conflict","unknown-outcome","scheduled-deletion","unsupported-state"] as const;
export type FailureCode = typeof failureCodes[number];
export class SecretFailure extends Error {
  constructor(readonly code: FailureCode) { super(code); }
}
export interface SecretWriter {
  store(ref: SecretReference, value: SecretMaterial, initial: boolean, signal?: AbortSignal): Promise<void>;
}
export interface SecretInspector {
  inspect(ref: SecretReference): Promise<"present" | "unobserved">;
}
export interface SecretReader {
  readExact(ref: SecretReference, authentication: SecretMaterial["authentication"], signal?: AbortSignal): Promise<SecretMaterial>;
}
export interface SecretRetirement {
  retire(ref: SecretReference): Promise<void>;
  scheduleDeletion(ref: SecretReference): Promise<void>;
}
