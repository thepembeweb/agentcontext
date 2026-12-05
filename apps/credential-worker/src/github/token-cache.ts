import { interruptible } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import { GitHubFailure } from "./transport";
import type { InstallationSession } from "./verification";

export type TrackGitHubAcquisition = (work: Promise<unknown>) => void;
export type IssueInstallationToken = (track: TrackGitHubAcquisition, invalidated: AbortSignal) => Promise<InstallationSession>;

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
  private readonly entries = new Map<string,{ partition: string; token: InstallationSession; invalidation: AbortController }>();
  private readonly pending = new Map<string,{ result: Promise<InstallationSession>; invalidation: AbortController }>();
  private acquisitions = 0;

  constructor(private readonly clock: Clock, private readonly limits: z.output<typeof cacheLimits>) {}

  private usable(token: InstallationSession) {
    return this.clock.now().getTime() < token.validUntil - this.limits.marginMs;
  }

  private identity(key: string) {
    return this.pending.get(key)?.invalidation ?? this.entries.get(key)?.invalidation;
  }

  invalidate(key: string) {
    const identity = this.identity(key);
    this.entries.delete(key);
    this.pending.delete(key);
    identity?.abort(new GitHubFailure("authority-denied"));
  }

  /** An obsolete action can discard its own acquisition without touching its successor. */
  invalidator(key: string) {
    const identity = this.identity(key);
    return () => {
      if (identity && identity === this.identity(key)) this.invalidate(key);
    };
  }

  async acquire(key: string, partition: string, signal: AbortSignal, issue: IssueInstallationToken) {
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
      if (this.acquisitions >= this.limits.concurrent) throw new GitHubFailure("busy");
      this.acquisitions++;
      const invalidation = new AbortController();
      const outstanding = new Set<Promise<void>>();
      const track: TrackGitHubAcquisition = work => {
        const settlement = work.then(() => {},() => {}).finally(() => { outstanding.delete(settlement); });
        outstanding.add(settlement);
      };
      const result = Promise.resolve().then(async () => {
        invalidation.signal.throwIfAborted();
        signal.throwIfAborted();
        const token = await issue(track,invalidation.signal);
        invalidation.signal.throwIfAborted();
        signal.throwIfAborted();
        if (!this.usable(token)) throw new GitHubFailure("invalid-credential");
        const siblings = [...this.entries].filter(([,entry]) => entry.partition === partition);
        const oldest = siblings[0];
        if (siblings.length >= this.limits.perInstallation && oldest) this.entries.delete(oldest[0]);
        const first = this.entries.keys().next().value;
        if (this.entries.size >= this.limits.entries && first !== undefined) this.entries.delete(first);
        this.entries.set(key,{ partition,token,invalidation });
        return token;
      }).finally(() => {
        if (this.pending.get(key)?.invalidation === invalidation) this.pending.delete(key);
        // The caller can leave before fetch or response disposal settles.
        if (outstanding.size) void Promise.all(outstanding).then(() => { this.acquisitions--; });
        else this.acquisitions--;
      });
      flight = { result,invalidation };
      this.pending.set(key,flight);
    }
    // Transport bounds the leader's issue sequence and classifies ambiguous POSTs.
    const invalidated = flight.invalidation.signal;
    const waiting = leader ? invalidated : AbortSignal.any([signal,invalidated]);
    const token = await interruptible(flight.result,waiting);
    invalidated.throwIfAborted();
    signal.throwIfAborted();
    if (!this.usable(token)) throw new GitHubFailure("invalid-credential");
    return token;
  }
}
