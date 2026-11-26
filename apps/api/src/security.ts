import { createHash, randomBytes, scrypt as callbackScrypt, timingSafeEqual } from "node:crypto";
import type { PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";

const parameters = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    callbackScrypt(password, salt, 32, parameters, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export class ScryptPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await deriveKey(password, salt);
    return `scrypt$32768$8$3$${salt.toString("base64url")}$${key.toString("base64url")}`;
  }

  async verify(password: string, passwordHash: string): Promise<boolean> {
    const parts = passwordHash.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt" || parts[1] !== "32768" ||
        parts[2] !== "8" || parts[3] !== "3" ||
        !/^[A-Za-z0-9_-]{22}$/.test(parts[4] ?? "") ||
        !/^[A-Za-z0-9_-]{43}$/.test(parts[5] ?? "")) return false;
    const salt = Buffer.from(parts[4] ?? "", "base64url");
    const expected = Buffer.from(parts[5] ?? "", "base64url");
    if (salt.length !== 16 || expected.length !== 32) return false;
    const actual = await deriveKey(password, salt);
    return timingSafeEqual(actual, expected);
  }
}

export class CryptoSessionTokenProvider implements SessionTokenProvider {
  async issue(): Promise<{ token: string; tokenHash: string }> {
    const token = randomBytes(32).toString("base64url");
    return { token, tokenHash: await this.hash(token) };
  }

  async hash(token: string): Promise<string> {
    return createHash("sha256").update(token, "utf8").digest("base64url");
  }

  async verify(token: string, tokenHash: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(tokenHash)) return false;
    const expected = Buffer.from(tokenHash, "base64url");
    const actual = Buffer.from(await this.hash(token), "base64url");
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  }
}
