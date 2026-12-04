import { createSecretKey, type KeyObject } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { SecretFailure } from "@agentcontext/credential-management";
import { keyId } from "./secret-format";

export interface Keyring {
  readonly active: string;
  readonly ids: readonly string[];
  lookup(id: string): KeyObject;
}
export function keyring(active: string, entries: ReadonlyMap<string,Buffer>, receiptKey?: Uint8Array): Keyring {
  if (entries.size > 16 || !entries.has(active)) throw new SecretFailure("invalid-configuration");
  const keys = new Map<string,KeyObject>();
  for (const [id,value] of entries) {
    if (!keyId.safeParse(id).success || value.length !== 32 || (receiptKey && value.equals(receiptKey))) {
      throw new SecretFailure("invalid-configuration");
    }
    const key = createSecretKey(value);
    if ([...keys.values()].some(existing => key.equals(existing))) throw new SecretFailure("invalid-configuration");
    keys.set(id,key);
  }
  return Object.freeze({ active,ids: Object.freeze([...keys.keys()]),lookup(id: string) {
    const key = keys.get(id);
    if (!key) throw new SecretFailure("invalid-configuration");
    return key;
  } });
}

const settings = z.object({ directory: z.string().max(4096).refine(isAbsolute),active: keyId,
  retained: z.array(keyId).max(15) }).strict();
/** Only the credential/action/key maintenance composition may open this protected directory. */
export async function loadKeyring(input: unknown,receiptKey?: Uint8Array): Promise<Keyring> {
  const parsed = settings.safeParse(input);
  if (!parsed.success) throw new SecretFailure("invalid-configuration");
  const { directory,active,retained } = parsed.data;
  const independentReceiptKey = receiptKey && Buffer.from(receiptKey);
  const entries = new Map<string,Buffer>();
  try {
    for (const id of [active,...retained]) {
      if (entries.has(id)) throw new SecretFailure("invalid-configuration");
      const file = await open(join(directory,id),"r");
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== 32 || (process.platform !== "win32" && (stat.mode & 0o037) !== 0)) {
          throw new SecretFailure("invalid-configuration");
        }
        const bytes = Buffer.alloc(33);
        try {
          const { bytesRead } = await file.read(bytes,0,bytes.length,0);
          if (bytesRead !== 32) throw new SecretFailure("invalid-configuration");
          entries.set(id,Buffer.from(bytes.subarray(0,32)));
        } finally { bytes.fill(0); }
      } finally { await file.close(); }
    }
    return keyring(active,entries,independentReceiptKey);
  } catch { throw new SecretFailure("invalid-configuration"); }
  finally { for (const key of entries.values()) key.fill(0); independentReceiptKey?.fill(0); }
}
