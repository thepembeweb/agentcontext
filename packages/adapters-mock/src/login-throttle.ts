import type { LoginThrottle } from "@agentcontext/ports";

export class InMemoryLoginThrottle implements LoginThrottle {
  private readonly attempts = new Map<string, { startedAt: number; count: number }>();

  async consume(clientKey: string, now: Date): Promise<boolean> {
    const timestamp = now.getTime();
    if (!clientKey || !Number.isFinite(timestamp)) throw new Error("Invalid login throttle context");
    const windowMs = 15 * 60 * 1000;
    for (const [key, entry] of this.attempts) {
      if (timestamp >= entry.startedAt + windowMs) this.attempts.delete(key);
    }
    const current = this.attempts.get(clientKey);
    if (!current) {
      this.attempts.set(clientKey, { startedAt: timestamp, count: 1 });
      return true;
    }
    if (timestamp < current.startedAt || current.count >= 5) return false;
    current.count += 1;
    return true;
  }

  async clear(clientKey: string): Promise<void> {
    if (!clientKey) throw new Error("Invalid login throttle context");
    this.attempts.delete(clientKey);
  }
}
