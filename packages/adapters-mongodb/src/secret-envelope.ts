import { createCipheriv, createDecipheriv, randomBytes, type KeyObject } from "node:crypto";
import { SecretFailure, validateMaterial, type SecretMaterial } from "@agentcontext/credential-management";
import { deploymentId, envelope, type Envelope } from "./secret-format";
import type { Keyring } from "./secret-keyring";
import type { mongoReference } from "@agentcontext/credential-management";
import type { z } from "zod";

type Ref = z.infer<typeof mongoReference>;
type Context = Ref & Pick<Envelope,"deployment"|"authentication"|"algorithm"|"format"|"createdAt">;
type Sealed = Envelope["payload"];
function aad(context: Context,kek?: { id: string; revision: number }) {
  return Buffer.from(JSON.stringify(["agentcontext",context.schemaVersion,context.format,context.algorithm,
    context.store,context.deployment,context.organisationId,context.credentialId,context.versionId,
    context.authentication,context.createdAt,...(kek ? ["wrap",kek.id,kek.revision] : ["payload"])]));
}
function seal(key: KeyObject | Buffer,plain: Buffer,context: Buffer): Sealed {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm",key,nonce,{ authTagLength: 16 });
  cipher.setAAD(context);
  const bytes = Buffer.concat([cipher.update(plain),cipher.final()]);
  return { nonce: nonce.toString("base64url"),ciphertext: bytes.toString("base64url"),tag: cipher.getAuthTag().toString("base64url") };
}
function unseal(key: KeyObject | Buffer,part: Sealed,context: Buffer) {
  const cipher = createDecipheriv("aes-256-gcm",key,Buffer.from(part.nonce,"base64url"),{ authTagLength: 16 });
  cipher.setAAD(context);
  cipher.setAuthTag(Buffer.from(part.tag,"base64url"));
  const first = cipher.update(Buffer.from(part.ciphertext,"base64url"));
  try { return Buffer.concat([first,cipher.final()]); }
  catch { throw new SecretFailure("unsupported-state"); }
  finally { first.fill(0); }
}
export function encryptVersion(ref: Ref,value: SecretMaterial,deployment: string,keys: Keyring,createdAt: number): Envelope {
  const material = validateMaterial(value);
  const context: Context = { ...ref,deployment: deploymentId.parse(deployment),authentication: material.authentication,
    algorithm: "AES-256-GCM",format: 1,createdAt };
  const dataKey = randomBytes(32), plaintext = Buffer.from(JSON.stringify(material));
  try {
    const payload = seal(dataKey,plaintext,aad(context));
    const wrapped = seal(keys.lookup(keys.active),dataKey,aad(context,{ id: keys.active,revision: 1 }));
    return envelope.parse({ ...context,payload,wrapped,kekId: keys.active,wrappingRevision: 1,retired: false });
  } finally { dataKey.fill(0); plaintext.fill(0); }
}
function unwrap(row: Envelope,keys: Keyring) {
  return unseal(keys.lookup(row.kekId),row.wrapped,aad(row,{ id: row.kekId,revision: row.wrappingRevision }));
}
export function decryptVersion(row: Envelope,keys: Keyring): SecretMaterial {
  const key = unwrap(row,keys);
  try {
    const plain = unseal(key,row.payload,aad(row));
    try {
      const material = validateMaterial(JSON.parse(new TextDecoder("utf-8",{ fatal: true }).decode(plain)));
      if (material.authentication !== row.authentication) throw new SecretFailure("unsupported-state");
      return material;
    } catch { throw new SecretFailure("unsupported-state"); }
    finally { plain.fill(0); }
  } finally { key.fill(0); }
}
export function authenticateWrapping(row: Envelope,keys: Keyring) { unwrap(row,keys).fill(0); }
export function rewrapVersion(row: Envelope,keys: Keyring) {
  const dataKey = unwrap(row,keys), wrappingRevision = row.wrappingRevision + 1;
  try {
    if (!Number.isSafeInteger(wrappingRevision)) throw new SecretFailure("unsupported-state");
    return { wrapped: seal(keys.lookup(keys.active),dataKey,aad(row,{ id: keys.active,revision: wrappingRevision })),
      kekId: keys.active,wrappingRevision };
  } finally { dataKey.fill(0); }
}
