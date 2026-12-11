import { confirmDeployment, keyring, validDeployment, vaultAccess, verifyProviderCompatibility } from "@agentcontext/adapters-mongodb/secrets";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { z } from "zod";

const reference = z.object({
  arn: z.string().regex(/^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/u),
  version: z.string().regex(/^[A-Za-z0-9-]{32,64}$/u)
}).strict();
const keyRef = reference.extend({ id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u) }).strict();
type ReadKey = (ref: z.infer<typeof reference>, signal: AbortSignal) => Promise<Buffer>;

export async function verifyPilotVault(db: MongoInfrastructure["db"], env: NodeJS.ProcessEnv, read: ReadKey, signal: AbortSignal) {
  const keys = z.array(keyRef).min(1).max(16).parse(JSON.parse(env.PILOT_VAULT_KEYS ?? "null"));
  const receiptRef = reference.parse(JSON.parse(env.PILOT_RECEIPT_KEY ?? "null"));
  const active = env.SECRET_ACTIVE_KEY_ID;
  const deployment = env.SECRET_DEPLOYMENT_ID;
  const arns = new Set([...keys, receiptRef].map(key => key.arn));
  if (!deployment || !validDeployment(deployment) || !active || !keys.some(key => key.id === active) ||
      new Set(keys.map(key => key.id)).size !== keys.length || arns.size !== keys.length + 1) {
    throw new Error("Invalid pilot keyring");
  }

  // Confirm the deployment pin before retrieving any key material.
  await verifyProviderCompatibility(db, "mongodb");
  await confirmDeployment(db, deployment);
  const entries = new Map<string, Buffer>();
  let receipt: Buffer | undefined;
  try {
    for (const { id, arn, version } of keys) {
      signal.throwIfAborted();
      entries.set(id, await read({ arn, version }, signal));
    }
    signal.throwIfAborted();
    receipt = await read(receiptRef, signal);
    signal.throwIfAborted();
    if (receipt.length !== 32) throw new Error("Invalid pilot receipt key");
    const ring = keyring(active, entries, receipt);
    for (const key of entries.values()) key.fill(0);
    receipt.fill(0);
    await vaultAccess(deployment, ring).confirm(db, true);
    await db.collection("secret_material").findOne({ deployment }, { projection: { _id: 1 }, timeoutMS: 5000 });
  } finally {
    for (const key of entries.values()) key.fill(0);
    receipt?.fill(0);
  }
}
