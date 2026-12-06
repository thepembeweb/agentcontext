import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function authorised(header: string | undefined, token: string) {
  if (header?.length !== 71 || !header.startsWith("Bearer ")) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header.slice(7)),digest(token));
}

export async function boundedBody(message: IncomingMessage, limit: number) {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of message) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += value.length;
    if (total > limit) throw new Error("Body exceeds channel limit");
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks,total).toString("utf8")) as unknown;
}
