import { interruptible, SecretFailure } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import type { SessionKeys } from "./aws-verification";

const usable = (keys: SessionKeys, now: number) => now + 60_000 < keys.expiration.getTime();
type Flight = { stop: AbortController; pending: Promise<SessionKeys>; waiters: number };
type Entry = { installation: string; keys: SessionKeys };

/** The map tracks joinable flights. The counter also includes detached requests which have yet to settle. */
export class AwsSessionCache {
  private readonly entries = new Map<string,Entry>();
  private readonly flights = new Map<string,Flight>();
  private acquiring = 0;
  constructor(private readonly clock: Clock) {}

  invalidate(key: string) {
    this.entries.delete(key);
    const flight = this.flights.get(key);
    if (!flight) return;
    this.flights.delete(key);
    flight.stop.abort(new SecretFailure("access-denied"));
  }

  get(key: string, installation: string, signal: AbortSignal, acquire: (signal: AbortSignal) => Promise<SessionKeys>,
    observe?: (state: "hit" | "miss" | "shared") => void) {
    signal.throwIfAborted();
    for (const [id,entry] of this.entries) {
      if (!usable(entry.keys,this.clock.now().getTime())) this.entries.delete(id);
    }
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key,hit);
      observe?.("hit");
      return Promise.resolve(hit.keys);
    }
    const existing = this.flights.get(key);
    const flight = existing ?? this.start(key,installation,signal,acquire);
    if (flight.waiters >= 16) throw new SecretFailure("throttled");
    observe?.(existing ? "shared" : "miss");
    flight.waiters++;
    return interruptible(flight.pending,AbortSignal.any([signal,flight.stop.signal])).finally(() => { flight.waiters--; });
  }

  withPhysicalAcquisition<T>(acquire: () => Promise<T>) {
    if (this.acquiring >= 4) throw new SecretFailure("throttled");
    this.acquiring++;
    return Promise.resolve().then(acquire).finally(() => { this.acquiring--; });
  }

  private start(key: string, installation: string, leader: AbortSignal, acquire: (signal: AbortSignal) => Promise<SessionKeys>) {
    const stop = new AbortController();
    const cancel = () => { if (this.flights.get(key) === flight) this.invalidate(key); };
    const signal = AbortSignal.any([stop.signal,leader]);
    const pending = this.withPhysicalAcquisition(async () => {
      signal.throwIfAborted();
      const keys = await acquire(signal);
      signal.throwIfAborted();
      if (this.flights.get(key) !== flight || !usable(keys,this.clock.now().getTime())) throw new SecretFailure("access-denied");
      const sameInstallation = [...this.entries].filter(([,entry]) => entry.installation === installation);
      if (sameInstallation.length >= 8) this.entries.delete(sameInstallation[0]![0]);
      if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(key,{ installation,keys });
      return keys;
    }).finally(() => {
      leader.removeEventListener("abort",cancel);
      if (this.flights.get(key) === flight) this.flights.delete(key);
    });
    const flight: Flight = { pending,stop,waiters: 0 };
    this.flights.set(key,flight);
    leader.addEventListener("abort",cancel,{ once: true });
    return flight;
  }
}
