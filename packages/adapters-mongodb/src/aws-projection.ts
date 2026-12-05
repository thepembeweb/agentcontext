import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { fingerprint } from "./fingerprint";

export const awsProjectionSeal = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().positive().safe(),
  issuedAt: z.number().int().positive().safe(),
  expiresAt: z.number().int().positive().safe(),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u)
}).strict();
export type AwsProjectionSeal = z.output<typeof awsProjectionSeal>;
export interface AwsProjectionTrust {
  deploymentDigest: string;
  scopeDigest: string;
  key: KeyObject;
}
type Context = Pick<AwsProjectionTrust,"deploymentDigest" | "scopeDigest">;
type Timing = Omit<AwsProjectionSeal,"signature">;
function message(context: Context,identity: unknown,timing: Timing) {
  return Buffer.from(fingerprint(["agentcontext-aws-protected-projection-v1",
    context.deploymentDigest,context.scopeDigest,identity,timing]),"hex");
}

export function awsProjectionTrust(context: Context,pem: string,expectedKeyDigest: string): AwsProjectionTrust {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || awsProjectionKeyDigest(key) !== expectedKeyDigest)
    throw new Error("Invalid AWS projection verification key");
  return Object.freeze({ ...context,key });
}

export function awsProjectionKeyDigest(key: KeyObject) {
  return createHash("sha256").update(key.export({ format: "der",type: "spki" })).digest("hex");
}

export function awsProjectionSigner(trust: AwsProjectionTrust,pem: string) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || awsProjectionKeyDigest(createPublicKey(key)) !== awsProjectionKeyDigest(trust.key))
    throw new Error("Invalid AWS projection signing key");
  return (identity: unknown,timing: Timing): AwsProjectionSeal => ({
    ...timing,signature: sign(null,message(trust,identity,timing),key).toString("base64url")
  });
}
export type AwsProjectionSigner = ReturnType<typeof awsProjectionSigner>;

export function authenticAwsProjection(trust: AwsProjectionTrust,identity: unknown,seal: AwsProjectionSeal) {
  const { signature,...timing } = seal;
  return timing.issuedAt < timing.expiresAt && timing.expiresAt - timing.issuedAt <= 30_000 &&
    verify(null,message(trust,identity,timing),trust.key,Buffer.from(signature,"base64url"));
}
