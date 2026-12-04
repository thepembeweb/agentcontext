import { timingSafeEqual } from "node:crypto";
import { MongoServerError, type Db } from "mongodb";
import { z } from "zod";
import { mongoReference, SecretFailure, storeFor, validateMaterial, type SecretInspector,
  type SecretReader, type SecretReference, type SecretRetirement, type SecretWriter, type StorageProvider } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { classify,fail,PersistenceError } from "./errors";
import type { MongoInfrastructure } from "./connection";
import { confirmDeployment,vaultAccess } from "./secret-vault";
export { configureVault,confirmDeployment,keyUsage,vaultAccess,type VaultAccess } from "./secret-vault";
import { authenticateWrapping, decryptVersion, encryptVersion, rewrapVersion } from "./secret-envelope";
import { deploymentId, envelope, keyId, materialView } from "./secret-format";
import type { Keyring } from "./secret-keyring";
export { secretRoles } from "./secret-roles";
export { keyring,loadKeyring,type Keyring } from "./secret-keyring";

export const validKeyId = (id: unknown) => keyId.safeParse(id).success;
export const validDeployment = (id: unknown) => deploymentId.safeParse(id).success;
const collection = "secret_material";
const timeoutMS = 5000;
const primary = { readPreference: "primary",readConcern: { level: "majority" },writeConcern: { w: "majority" } } as const;
function scoped(input: SecretReference,deployment: string) {
  const ref = mongoReference.safeParse(input);
  if (!ref.success) throw new SecretFailure("invalid-request");
  if (!deploymentId.safeParse(deployment).success) throw new SecretFailure("invalid-configuration");
  return { ...ref.data,deployment };
}
async function safe<T>(mutation: boolean,work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof SecretFailure) throw error;
    if (error instanceof PersistenceError && error.code === "conflict") throw new SecretFailure("conflict");
    if (error instanceof PersistenceError && error.code === "invalid_input") throw new SecretFailure("invalid-configuration");
    if (error instanceof MongoServerError && error.code === 13) throw new SecretFailure("access-denied");
    throw new SecretFailure(mutation ? "unknown-outcome" : classify(error).code === "timeout" ? "timeout" : "unavailable");
  }
}
async function exact(db: Db,filter: ReturnType<typeof scoped>,signal?: AbortSignal) {
  const doc = await db.collection(collection,primary).findOne(filter,{ projection: { _id: 0 },timeoutMS,...(signal && { signal }) });
  if (!doc) throw new SecretFailure("missing-version");
  const row = envelope.safeParse(doc);
  if (!row.success || !Object.entries(filter).every(([k,v]) => doc[k] === v)) throw new SecretFailure("unsupported-state");
  return row.data;
}
export function mongoResolution(db: Db,deployment: string,keys: Keyring): SecretReader {
  return { async readExact(input,auth,signal) {
    const filter = scoped(input,deployment);
    return safe(false,async () => {
      const approved = await vaultAccess(deployment,keys).confirm(db,false,false);
      const row = await exact(db,filter,signal);
      if (row.retired || row.authentication !== auth || !approved.includes(row.kekId)) throw new SecretFailure("unsupported-state");
      return decryptVersion(row,keys);
    });
  } };
}
export function mongoAdministration(runtime: MongoInfrastructure,deployment: string,keys: Keyring,clock: Clock): SecretWriter {
  const access = vaultAccess(deployment,keys);
  return { async store(input,value,_initial,signal) {
    const filter = scoped(input,deployment), material = validateMaterial(value);
    const now = clock.now().getTime();
    await safe(true,() => runtime.transaction("vault-store",async tx => {
      await access.fence(tx);
      signal?.throwIfAborted();
      const table = tx.collection(collection);
      const doc = await table.findOne(filter);
      if (!doc) {
        await table.insertOne(encryptVersion(filter,material,deployment,keys,now));
      } else {
        const { _id,...record } = doc;
        const parsed = envelope.safeParse(record);
        if (!parsed.success || parsed.data.retired || parsed.data.authentication !== material.authentication) fail("conflict");
        const stored = parsed.data;
        const original = Buffer.from(JSON.stringify(decryptVersion(stored,keys)));
        const retry = Buffer.from(JSON.stringify(material));
        try {
          if (original.length !== retry.length || !timingSafeEqual(original,retry)) fail("conflict");
        } finally { original.fill(0); retry.fill(0); }
      }
    }));
  } };
}
const metadata = mongoReference.extend({ deployment: deploymentId,retired: z.boolean() });
export function mongoInspection(db: Db,deployment: string): SecretInspector {
  return { async inspect(input) {
    const filter = scoped(input,deployment);
    return safe(false,async () => {
      await confirmDeployment(db,deployment);
      const doc = await db.collection(materialView,primary).findOne(filter,{ timeoutMS });
      if (!doc) return "unobserved";
      const parsed = metadata.safeParse(doc);
      if (!parsed.success || parsed.data.retired) throw new SecretFailure("unsupported-state");
      return "present";
    });
  } };
}
/** The credential lifecycle authorises each exact reference before invoking the cleanup capability. */
export function mongoRetirement(db: Db,deployment: string): SecretRetirement {
  return { async retire(input) {
    const filter = scoped(input,deployment);
    await safe(true,async () => {
      await confirmDeployment(db,deployment);
      const result = await db.collection(collection,primary).updateOne(filter,{ $set: { retired: true } },{ timeoutMS });
      if (!result.matchedCount) throw new SecretFailure("missing-version");
    });
  },async scheduleDeletion(input) {
    const filter = scoped(input,deployment);
    await safe(true,async () => {
      await confirmDeployment(db,deployment);
      // Preserve the unique identity so a delayed immutable insert cannot resurrect cleaned material.
      const result = await db.collection(collection,primary).replaceOne(filter,{ ...filter,retired: true,removed: true },{ timeoutMS });
      if (!result.matchedCount) throw new SecretFailure("missing-version");
    });
  } };
}
const rotation = z.object({ ref: mongoReference,from: keyId,to: keyId,revision: z.number().int().positive().safe() }).strict();
export function mongoKeyMaintenance(runtime: MongoInfrastructure,deployment: string,keys: Keyring) {
  const db = runtime.db, access = vaultAccess(deployment,keys);
  return {
    async rewrap(input: z.infer<typeof rotation>) {
      const parsed = rotation.safeParse(input);
      if (!parsed.success || parsed.data.to !== keys.active || parsed.data.from === keys.active) throw new SecretFailure("invalid-request");
      const { ref,from,to,revision } = parsed.data;
      const filter = scoped(ref,deployment);
      return safe(true,() => runtime.transaction("vault-rewrap",async tx => {
        await access.fence(tx);
        const table = tx.collection(collection);
        const doc = await table.findOne(filter);
        if (!doc) fail("conflict");
        const { _id,...record } = doc;
        const parsedRow = envelope.safeParse(record);
        if (!parsedRow.success) fail("conflict");
        const row = parsedRow.data;
        if (row.kekId === to && row.wrappingRevision === revision+1) {
          authenticateWrapping(row,keys);
          return "already-rewrapped";
        }
        if (row.kekId !== from || row.wrappingRevision !== revision) fail("conflict");
        const fields = rewrapVersion(row,keys);
        const result = await table.updateOne({ ...filter,kekId: from,wrappingRevision: revision,
          "wrapped.nonce": row.wrapped.nonce,"wrapped.ciphertext": row.wrapped.ciphertext,"wrapped.tag": row.wrapped.tag,
          "payload.nonce": row.payload.nonce,"payload.ciphertext": row.payload.ciphertext,"payload.tag": row.payload.tag,
          authentication: row.authentication,createdAt: row.createdAt,
          format: row.format,algorithm: row.algorithm },{ $set: fields });
        if (result.matchedCount !== 1) fail("conflict");
        return "rewrapped";
      }));
    },
    async rewrapBatch(from: string) {
      if (!keyId.safeParse(from).success || from === keys.active) throw new SecretFailure("invalid-request");
      const entries = await safe(false,() => db.collection(collection,primary).find({ deployment,kekId: from },{
        projection: { _id: 0,organisationId: 1,credentialId: 1,versionId: 1,wrappingRevision: 1,schemaVersion: 1,store: 1 },
        hint: "key_dependencies",timeoutMS }).limit(32).toArray());
      for (const entry of entries) {
        const { wrappingRevision,...ref } = entry;
        const parsed = mongoReference.safeParse(ref);
        if (!parsed.success) throw new SecretFailure("unsupported-state");
        await this.rewrap({ ref: parsed.data,from,to: keys.active,revision: wrappingRevision });
      }
      return entries.length;
    },
    async dependencies(id: string) {
      if (!keyId.safeParse(id).success) throw new SecretFailure("invalid-request");
      return safe(false,() => db.collection(collection,primary).countDocuments({ kekId: id },{ timeoutMS,hint: "key_dependencies" }));
    }
  };
}
export async function verifyProviderCompatibility(db: Db,provider: StorageProvider) {
  const store = storeFor(provider);
  return safe(false,async () => {
    const pin = await db.collection<{ _id: string; store: string }>("schema_control",primary).findOne({ _id: "credential-storage" },{ timeoutMS });
    if (pin && pin.store !== store) throw new SecretFailure("provider-mismatch");
    for (const table of ["connector_credential_operations","connector_credential_versions"]) {
      if (await db.collection(table,primary).findOne({ "ref.store": { $ne: store } },{ projection: { _id: 1 },timeoutMS })) {
        throw new SecretFailure("provider-mismatch");
      }
    }
  });
}
