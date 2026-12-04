import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import { GitHubFailure, interruptible } from "./transport";
import type { InstallationSession } from "./verification";

const cacheLimits = z.object({
  entries: z.coerce.number().int().min(1).max(256).default(64),
  perInstallation: z.coerce.number().int().min(1).max(32).default(8),
  concurrent: z.coerce.number().int().min(1).max(16).default(4),
  marginMs: z.coerce.number().int().min(30_000).max(300_000).default(60_000)
}).strict();

export function githubTokenCacheLimits(env: NodeJS.ProcessEnv) {
  const result = cacheLimits.safeParse({ entries: env.GITHUB_TOKEN_CACHE_ENTRIES,perInstallation: env.GITHUB_TOKEN_CACHE_PER_INSTALLATION,
    concurrent: env.GITHUB_TOKEN_CACHE_CONCURRENT,marginMs: env.GITHUB_TOKEN_CACHE_MARGIN_MS });
  if (!result.success) throw new GitHubFailure("invalid-configuration");
  return result.data;
}

export class GitHubTokenCache {
  private readonly entries = new Map<string,{ partition: string; token: InstallationSession }>();
  private readonly pending = new Map<string,Promise<InstallationSession>>();

  constructor(private readonly clock: Clock, private readonly limits: z.output<typeof cacheLimits>) {}

  private usable(token: InstallationSession) {
    return this.clock.now().getTime() < token.validUntil - this.limits.marginMs;
  }

  invalidate(key: string) { this.entries.delete(key); }

  async acquire(key: string, partition: string, signal: AbortSignal, issue: () => Promise<InstallationSession>) {
    signal.throwIfAborted();
    for (const [id, entry] of this.entries) if (!this.usable(entry.token)) this.entries.delete(id);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key,hit);
      return hit.token;
    }
    let flight = this.pending.get(key);
    const leader = !flight;
    if (!flight) {
      if (this.pending.size >= this.limits.concurrent) throw new GitHubFailure("busy");
      flight = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const token = await issue();
        signal.throwIfAborted();
        if (!this.usable(token)) throw new GitHubFailure("invalid-credential");
        const siblings = [...this.entries].filter(([,entry]) => entry.partition === partition);
        const oldest = siblings[0];
        if (siblings.length >= this.limits.perInstallation && oldest) this.entries.delete(oldest[0]);
        const first = this.entries.keys().next().value;
        if (this.entries.size >= this.limits.entries && first !== undefined) this.entries.delete(first);
        this.entries.set(key,{ partition,token });
        return token;
      }).finally(() => { this.pending.delete(key); });
      this.pending.set(key,flight);
    }
    // Transport bounds the leader's issue sequence and classifies ambiguous POSTs.
    const token = await (leader ? flight : interruptible(flight,signal));
    signal.throwIfAborted();
    if (!this.usable(token)) throw new GitHubFailure("invalid-credential");
    return token;
  }
}
