import { sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { fingerprint } from "./fingerprint";

export const githubEvidenceSeal = z.object({
  version: z.literal(1),
  publishedAt: z.number().int().positive().safe(),
  validUntil: z.number().int().positive().safe(),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u)
}).strict();
type Seal = z.output<typeof githubEvidenceSeal>;

function message(identity: unknown, publishedAt: number, validUntil: number) {
  return Buffer.from(fingerprint(["agentcontext-github-tool-evidence-v1",identity,publishedAt,validUntil]),"hex");
}

export function sealGitHubEvidence(key: KeyObject, identity: unknown, publishedAt: number, validUntil: number): Seal {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519" || publishedAt >= validUntil) {
    throw new Error("Invalid GitHub evidence signing authority");
  }
  return { version: 1,publishedAt,validUntil,
    signature: sign(null,message(identity,publishedAt,validUntil),key).toString("base64url") };
}

export function authenticGitHubEvidence(key: KeyObject, identity: unknown, seal: Seal) {
  const { publishedAt,validUntil,signature } = seal;
  return key.type === "public" && key.asymmetricKeyType === "ed25519" && publishedAt < validUntil &&
    verify(null,message(identity,publishedAt,validUntil),key,Buffer.from(signature,"base64url"));
}
