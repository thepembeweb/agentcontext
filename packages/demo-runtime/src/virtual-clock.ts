import type { Clock } from "@agentcontext/ports";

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
