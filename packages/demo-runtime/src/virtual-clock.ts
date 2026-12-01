import { maximumAdvanceMs } from "@agentcontext/contracts";
import type { Clock } from "@agentcontext/ports";

/** A generation owns its offset. Legacy fixtures track the host; fixed fixtures move only on advance. */
export class OperationalClock implements Clock {
  private readonly manual: VirtualClock | null;
  private offset = 0;
  private latest = -Infinity;
  constructor(private readonly source: Clock, initial: string | null) {
    this.manual = initial ? new VirtualClock(new Date(initial)) : null;
  }
  now() {
    if (this.manual) return this.manual.now();
    const time = this.source.now().getTime() + this.offset;
    if (!Number.isFinite(time)) return new Date(NaN);
    this.latest = Math.max(this.latest, time);
    return new Date(this.latest);
  }
  advance(ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > maximumAdvanceMs) throw new RangeError("Invalid simulation advance");
    if (this.manual) {
      this.manual.advance(ms);
      return;
    }
    const sample = this.source.now().getTime();
    const next = Math.max(this.latest, sample + this.offset) + ms;
    if (!Number.isFinite(new Date(next).getTime())) throw new RangeError("Invalid simulation clock");
    this.offset = next - sample;
    this.latest = next;
  }
}

/** A trusted simulation host owns this clock. All injected consumers observe the same UTC instant. */
export class VirtualClock implements Clock {
  private time: number;
  constructor(initial: Date) {
    this.time = initial.getTime();
    if (!Number.isFinite(this.time)) throw new RangeError("Invalid virtual clock");
  }
  now() { return new Date(this.time); }
  advance(milliseconds: number) {
    const next = this.time + milliseconds;
    if (!Number.isSafeInteger(milliseconds) || !Number.isFinite(new Date(next).getTime())) throw new RangeError("Invalid clock movement");
    this.time = next;
  }
}
