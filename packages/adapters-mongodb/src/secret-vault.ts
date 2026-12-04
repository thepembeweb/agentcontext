import { createHmac,hkdfSync,timingSafeEqual } from "node:crypto";
import type { Db } from "mongodb";
import { SecretFailure,type SecretReference,type SecretMaterial } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import { fail,PersistenceError } from "./errors";
import { authenticateWrapping } from "./secret-envelope";
import { deploymentId,envelope,keyId } from "./secret-format";
import type { Keyring } from "./secret-keyring";
import type { TransactionContext } from "./transaction";
import { vaultConfiguration,type VaultConfiguration } from "./vault-format";

const singleton = { _id: "vault" } as const;
type Stored = VaultConfiguration & { _id: string };
type Fence = { _id: string; schemaVersion: 1; deployment: string; revision: number; sequence: number };
type Command = "initialize" | "register" | "activate-key" | "retire-key";
function incompatible(): never { throw new SecretFailure("invalid-configuration"); }
function confirmation(keys: Keyring,presented: string,deployment: string,approved: string) {
  const derived = Buffer.from(hkdfSync("sha256",keys.lookup(presented),"agentcontext/mongodb/v1","key-confirmation",32));
  try { return createHmac("sha256",derived).update(JSON.stringify(["agentcontext","mongodb",1,"confirm",deployment,approved])).digest(); }
  finally { derived.fill(0); }
}
function matches(keys: Keyring,presented: string,deployment: string,approved: VaultConfiguration["keys"][number]) {
  return timingSafeEqual(confirmation(keys,presented,deployment,approved.id),Buffer.from(approved.confirmation,"base64url"));
}
function decode(row: Stored | null,deployment: string) {
  if (!row) return incompatible();
  const { _id,...record } = row;
  const parsed = vaultConfiguration.safeParse(record);
  if (_id !== singleton._id || !parsed.success || parsed.data.deployment !== deployment) return incompatible();
  return parsed.data;
}
function check(vault: VaultConfiguration,keys: Keyring,options: { write?: boolean; complete?: boolean; registering?: string } = {}) {
  for (const id of keys.ids) {
    const approved = vault.keys.find(k => k.id === id);
    if (!approved && id === options.registering) continue;
    if (!approved || !matches(keys,id,vault.deployment,approved)) incompatible();
  }
  if (options.write && !vault.keys.some(k => k.id === keys.active && k.state === "active")) incompatible();
  if (options.complete && vault.keys.some(k => (k.state === "retained" || k.state === "active") && !keys.ids.includes(k.id))) incompatible();
}
async function lock(tx: TransactionContext,vault: VaultConfiguration) {
  const result = await tx.collection<Fence>("secret_vault_fence").updateOne({ ...singleton,deployment: vault.deployment,
    revision: vault.revision },{ $inc: { sequence: 1 } });
  if (!result.matchedCount) fail("conflict");
}
export function vaultAccess(deployment: string,keys: Keyring) {
  if (!deploymentId.safeParse(deployment).success) incompatible();
  return {
    async confirm(db: Db,write: boolean,complete = true) {
      const vault = decode(await db.collection<Stored>("secret_vault").findOne(singleton,{ timeoutMS: 5000,readPreference: "primary",readConcern: { level: "majority" } }),deployment);
      check(vault,keys,{ write,complete });
      if (complete) {
        const fence = await db.collection<Fence>("secret_vault_fence").findOne({ ...singleton,deployment,revision: vault.revision },
          { projection: { _id: 1 },timeoutMS: 5000,readPreference: "primary",readConcern: { level: "majority" } });
        if (!fence) incompatible();
      }
      return vault.keys.filter(k => k.state === "active" || k.state === "retained").map(k => k.id);
    },
    async fence(tx: TransactionContext,candidate?: { ref: SecretReference; authentication: SecretMaterial["authentication"] }) {
      const stored = await tx.collection<Stored>("secret_vault").findOne(singleton);
      let vault: VaultConfiguration;
      try {
        vault = decode(stored,deployment);
        check(vault,keys,{ write: true,complete: true });
      } catch (error) {
        if (error instanceof SecretFailure) fail("invalid_input");
        throw error;
      }
      await lock(tx,vault);
      if (candidate) {
        const doc = await tx.collection("secret_material").findOne({ ...candidate.ref,deployment });
        if (!doc) fail("conflict");
        const { _id,...record } = doc;
        const parsed = envelope.safeParse(record);
        if (!parsed.success || parsed.data.retired || parsed.data.authentication !== candidate.authentication ||
          !vault.keys.some(k => k.id === parsed.data.kekId && (k.state === "active" || k.state === "retained"))) fail("conflict");
        authenticateWrapping(parsed.data,keys);
      }
    }
  };
}
export type VaultAccess = ReturnType<typeof vaultAccess>;
export async function confirmDeployment(db: Db,deployment: string) {
  const fence = await db.collection<Fence>("secret_vault_fence").findOne({ ...singleton,deployment },{ projection: { _id: 1 },timeoutMS: 5000 });
  const pin = await db.collection<{ _id: string; store: string }>("schema_control").findOne({ _id: "credential-storage",store: "mongodb" },
    { projection: { _id: 1 },timeoutMS: 5000 });
  if (!fence || !pin) incompatible();
}
export async function configureVault(runtime: MongoInfrastructure,deployment: string,keys: Keyring,clock: Clock,command: Command,id: string) {
  if (!deploymentId.safeParse(deployment).success || !keyId.safeParse(id).success ||
    !["initialize","register","activate-key","retire-key"].includes(command)) incompatible();
  const now = clock.now().getTime();
  const apply = async (tx: TransactionContext) => {
    const configs = tx.collection<Stored>("secret_vault"), fences = tx.collection<Fence>("secret_vault_fence");
    const row = await configs.findOne(singleton);
    if (!row) {
      if (command !== "initialize" || keys.active !== id || keys.ids.length !== 1) fail("invalid_input");
      const pins = tx.collection<{ _id: string; store: string }>("schema_control");
      if (await pins.findOne({ _id: "credential-storage" })) fail("conflict");
      for (const name of ["secret_material","connector_credential_versions","connector_credential_operations"]) {
        if (await tx.collection(name).findOne({})) fail("conflict");
      }
      await pins.insertOne({ _id: "credential-storage",store: "mongodb" });
      const vault = vaultConfiguration.parse({ schemaVersion: 1,store: "mongodb",deployment,revision: 1,confirmationFormat: 1,
        lastRotationAt: null,keys: [{ id,state: "active",provisionedAt: now,confirmation: confirmation(keys,id,deployment,id).toString("base64url") }] });
      await configs.insertOne({ ...singleton,...vault });
      await fences.insertOne({ ...singleton,schemaVersion: 1,deployment,revision: 1,sequence: 0 });
      return { revision: 1,activeKeyId: id };
    }
    const vault = decode(row,deployment);
    const original = JSON.stringify(vault.keys);
    const current = vault.keys.find(k => k.state === "active")!;
    const entry = vault.keys.find(k => k.id === id);
    check(vault,keys,{ complete: true,write: !(command === "activate-key" && current.id === id),
      ...(command === "register" && { registering: id }) });
    if (command === "initialize") { if (current.id !== id) fail("conflict"); }
    else if (command === "register") {
      if (!keys.ids.includes(id) || entry?.state === "retired") fail("conflict");
      if (!entry) {
        if (vault.keys.some(k => matches(keys,id,deployment,k))) fail("conflict");
        vault.keys.push({ id,state: "candidate",provisionedAt: now,confirmation: confirmation(keys,id,deployment,id).toString("base64url") });
      }
    } else if (command === "activate-key") {
      if (!entry || !keys.ids.includes(id) || (entry.state !== "candidate" && entry.state !== "active")) fail("conflict");
      if (entry.state !== "active") { current.state = "retained"; entry.state = "active"; vault.lastRotationAt = now; }
    } else {
      if (!entry || entry.state === "active" || await tx.collection("secret_material").findOne({ kekId: id })) fail("conflict");
      entry.state = "retired";
    }
    const changed = original !== JSON.stringify(vault.keys);
    if (changed) {
      await lock(tx,vault);
      vault.revision++;
      if (!vaultConfiguration.safeParse(vault).success) fail("invalid_input");
      await configs.replaceOne({ ...singleton,revision: row.revision },vault);
      await fences.updateOne(singleton,{ $set: { revision: vault.revision } });
    }
    return { revision: vault.revision,activeKeyId: vault.keys.find(k => k.state === "active")!.id };
  };
  const transition = async (tx: TransactionContext) => {
    try { return await apply(tx); }
    catch (error) { if (error instanceof SecretFailure) fail("invalid_input"); throw error; }
  };
  try { return await runtime.transaction("vault-configuration",transition); }
  catch (error) {
    if (error instanceof PersistenceError && (error.code === "duplicate" || error.code === "unknown_outcome")) {
      return runtime.readRecoveryReceipt(transition);
    }
    throw error;
  }
}
export async function keyUsage(db: Db,deployment: string,keys: Keyring,clock: Clock,id: string,estimate?: string) {
  if (estimate !== undefined && !/^[0-9]{1,15}$/u.test(estimate)) incompatible();
  const vault = decode(await db.collection<Stored>("secret_vault").findOne(singleton,{ timeoutMS: 5000 }),deployment);
  check(vault,keys,{ write: true,complete: true });
  const key = vault.keys.find(k => k.id === id);
  if (!key) return incompatible();
  const dependentVersions = await db.collection("secret_material").countDocuments({ kekId: id },{ hint: "key_dependencies",timeoutMS: 5000 });
  return { keyId: id,state: key.state,revision: vault.revision,provisionedAt: key.provisionedAt,
    ageDays: Math.max(0,Math.floor((clock.now().getTime()-key.provisionedAt)/86400000)),lastRotationAt: vault.lastRotationAt,
    dependentVersions,estimatedWrapAttempts: estimate === undefined ? null : Number(estimate),operatorCeiling: 2**20,
    reviewUsage: estimate === undefined ? null : Number(estimate) >= 0.8 * 2**20 };
}
