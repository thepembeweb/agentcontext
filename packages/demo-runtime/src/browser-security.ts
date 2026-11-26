import type { PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, key, 256);
  return new Uint8Array(bits);
}

/** Synthetic browser-demo credentials only; the browser is not a security boundary. */
export class BrowserDemoPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    return `demo-pbkdf2$100000$${encode(salt)}$${encode(await derive(password, salt))}`;
  }

  async verify(password: string, passwordHash: string): Promise<boolean> {
    const parts = passwordHash.split("$");
    if (parts.length !== 4 || parts[0] !== "demo-pbkdf2" || parts[1] !== "100000" ||
        !/^[A-Za-z0-9_-]{22}$/.test(parts[2] ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(parts[3] ?? "")) return false;
    const salt = decode(parts[2] ?? "");
    const expected = decode(parts[3] ?? "");
    if (salt.length !== 16 || expected.length !== 32) return false;
    return equal(await derive(password, salt), expected);
  }
}

/** Browser sessions are synthetic and local to the demo page. */
export class BrowserDemoTokenProvider implements SessionTokenProvider {
  async issue(): Promise<{ token: string; tokenHash: string }> {
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    return { token, tokenHash: await this.hash(token) };
  }

  async hash(token: string): Promise<string> {
    return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  }

  async verify(token: string, tokenHash: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(tokenHash)) return false;
    return equal(decode(await this.hash(token)), decode(tokenHash));
  }
}
