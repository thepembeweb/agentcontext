/** One consumer per runtime generation. A client owns neither its timer nor its lifetime. */
export class ExecutionPump {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private stopped = false;
  private signalled = false;
  private due = Infinity;
  private retryMs = 25;
  constructor(
    private readonly pending: () => number,
    private readonly process: () => Promise<unknown>,
    private readonly interrupt: () => void,
    private readonly reconcile: () => Promise<number | null> = async () => null,
    private readonly now: () => number = Date.now
  ) {}
  wake(delay = 0) {
    if (this.stopped) return;
    if (this.active) { this.signalled = true; return; }
    const due = this.now() + delay;
    // A virtual advance can reach an existing operational deadline before its host timer fires.
    if (delay > 0 && this.timer !== undefined && this.due <= due) return;
    clearTimeout(this.timer);
    this.due = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().catch(() => {}); // tick retains the queued delivery and schedules a bounded backoff.
    }, delay);
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.active) {
      await this.active;
      if (this.pending()) await this.tick();
      return;
    }
    let next: number | null = null;
    this.active = (async () => {
      next = await this.reconcile();
      const amount = Math.min(this.pending(), 32);
      for (let i = 0; i < amount && !this.stopped; i++) await this.process();
      if (amount && !this.stopped) next = await this.reconcile();
    })();
    try {
      await this.active;
      this.retryMs = 25;
    } catch (error) {
      this.retryMs = Math.min(5000, this.retryMs * 2);
      next = this.retryMs;
      throw error;
    } finally {
      this.active = undefined;
      const immediate = this.signalled;
      this.signalled = false;
      if (immediate || this.pending()) this.wake(immediate ? 0 : this.retryMs);
      else if (next !== null) this.wake(next);
    }
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.interrupt();
    await this.active?.catch(() => {});
  }
}
