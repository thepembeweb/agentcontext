import type { Clock } from "@agentcontext/ports";

export type AtlassianAccess = { accessToken: string; expiresAt: number };

export class AtlassianTokenCache {
  private readonly entries = new Map<string, {
    token: AtlassianAccess; connectorId: string; credentialVersion: string;
  }>();

  constructor(private readonly clock: Clock) {}

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.clock.now().getTime() < entry.token.expiresAt) return entry.token;
    this.entries.delete(key);
    return undefined;
  }

  remember(key: string, token: AtlassianAccess, connectorId: string, credentialVersion: string) {
    const now = this.clock.now().getTime();
    if (now >= token.expiresAt) return;
    for (const [id, entry] of this.entries) {
      if (now >= entry.token.expiresAt) this.entries.delete(id);
    }
    this.entries.delete(key);
    const oldest = this.entries.keys().next();
    if (this.entries.size >= 64 && !oldest.done) this.entries.delete(oldest.value);
    this.entries.set(key, { token, connectorId, credentialVersion });
  }

  invalidate(connectorId?: string, credentialVersion?: string) {
    for (const [key, entry] of this.entries) {
      if ((connectorId === undefined || connectorId === entry.connectorId) &&
        (credentialVersion === undefined || credentialVersion === entry.credentialVersion)) this.entries.delete(key);
    }
  }
}
