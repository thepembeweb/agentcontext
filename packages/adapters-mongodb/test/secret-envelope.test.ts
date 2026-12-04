import { createDecipheriv,randomBytes } from "node:crypto";
import { expect,it } from "vitest";
import { configuredProvider,mongoReference,versionReference } from "@agentcontext/credential-management";
import { decryptVersion,encryptVersion,rewrapVersion } from "../src/secret-envelope";
import { keyring } from "../src/secret-keyring";
import { envelope,type Envelope } from "../src/secret-format";

const binding = { provider: "github",authentication: "github-installation",organisationId: "org",connectorId: "connector",
  originId: "installation",ownerId: null,workspaceId: null } as const;
const ref = mongoReference.parse(versionReference(binding,"one","mongodb"));
const old = randomBytes(32),next = randomBytes(32), keys = keyring("v1",new Map([["v1",old],["v2",next]]));
const material = { authentication: binding.authentication,privateKey: randomBytes(28).toString("hex") };
const row = encryptVersion(ref,material,"test",keys,1);
const flip = (s: string) => (s.startsWith("A") ? "B" : "A")+s.slice(1);

it("selects MongoDB on fresh deployments, preserves AWS identities, rejects unsupported configuration",() => {
  expect(configuredProvider(undefined)).toBe("mongodb");
  expect(configuredProvider("aws-secrets-manager")).toBe("aws-secrets-manager");
  for (const input of ["","AWS",null,{},["mongodb"]]) expect(() => configuredProvider(input)).toThrow("invalid-configuration");
  expect(versionReference(binding,"one","aws-secrets-manager")).toEqual({ ...ref,store: "secrets-manager" });
  expect(() => keyring("v1",new Map([["v1",old]]),old)).toThrow("invalid-configuration");
  expect(() => keyring("v1",new Map([["v1",old],["v2",old]]))).toThrow("invalid-configuration");
});
it("uses independent random DEKs and nonces for equal material and preserves payload through rewrap",() => {
  const second = encryptVersion(mongoReference.parse(versionReference(binding,"two","mongodb")),material,"test",keys,1);
  // Independently exercise the published wrapping format. Compare only booleans so failures never print keys.
  const dek = (r: Envelope) => {
    const d = createDecipheriv("aes-256-gcm",old,Buffer.from(r.wrapped.nonce,"base64url"),{ authTagLength: 16 });
    d.setAAD(Buffer.from(JSON.stringify(["agentcontext",1,1,"AES-256-GCM","mongodb","test","org",
      r.credentialId,r.versionId,r.authentication,1,"wrap","v1",1])));
    d.setAuthTag(Buffer.from(r.wrapped.tag,"base64url"));
    return Buffer.concat([d.update(Buffer.from(r.wrapped.ciphertext,"base64url")),d.final()]);
  };
  const firstKey = dek(row),secondKey = dek(second);
  try { expect(firstKey.equals(secondKey)).toBe(false); } finally { firstKey.fill(0); secondKey.fill(0); }
  expect(new Set([row.payload.nonce,row.wrapped.nonce,second.payload.nonce,second.wrapped.nonce]).size).toBe(4);
  const rotated = keyring("v2",new Map([["v1",old],["v2",next]]));
  const changed = { ...row,...rewrapVersion(row,rotated) };
  expect(changed.wrappingRevision).toBe(2);
  expect(changed.payload).toEqual(row.payload);
  expect(JSON.stringify(decryptVersion(changed,keyring("v2",new Map([["v2",next]]))))===JSON.stringify(material)).toBe(true);
});
it.each(["ciphertext","nonce","tag"] as const)("authenticates both copies of %s",field => {
  for (const part of ["payload","wrapped"] as const) {
    const changed = structuredClone(row);
    changed[part][field] = flip(changed[part][field]);
    expect(() => decryptVersion(envelope.parse(changed),keys)).toThrow("unsupported-state");
  }
});
it.each([{ organisationId: "other" },{ deployment: "other" },{ credentialId: "a".repeat(64) },
  { versionId: "a".repeat(64) },{ authentication: "workspace-role" },{ kekId: "v2" },{ wrappingRevision: 2 },{ createdAt: 2 }])(
  "authenticates substituted context %j",change => {
    expect(() => decryptVersion(envelope.parse({ ...row,...change }),keys)).toThrow("unsupported-state");
  });
it("rejects wrong or missing keys, malformed fields, oversized and noncanonical encodings",() => {
  expect(() => decryptVersion(row,keyring("v1",new Map([["v1",next]])))).toThrow("unsupported-state");
  expect(() => decryptVersion(row,keyring("v2",new Map([["v2",next]])))).toThrow("invalid-configuration");
  for (const override of [{ schemaVersion: 2 },{ store: "secrets-manager" },{ algorithm: "AES-128-GCM" },{ format: 2 },
    { payload: { ...row.payload,tag: "a".repeat(21) } },{ payload: { ...row.payload,ciphertext: "a".repeat(43692) } },
    { payload: { ...row.payload,nonce: row.payload.nonce+"=" } },{ wrapped: { ...row.wrapped,ciphertext: "AB" } },
    { wrapped: { ...row.wrapped,tag: "B".repeat(22) } },{ extraneous: true }]) {
    expect(envelope.safeParse({ ...row,...override }).success).toBe(false);
  }
});
