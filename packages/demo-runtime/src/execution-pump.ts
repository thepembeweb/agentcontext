/** One consumer per runtime generation. A client owns neither its timer nor its lifetime. */
export class ExecutionPump {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<void> | undefined;
  private stopped = false;
  private retryMs = 25;
  constructor(
    private readonly pending: () => number,
    private readonly process: () => Promise<unknown>,
    private readonly interrupt: () => void
  ) {}
  wake(delay = 0) {
    if (this.timer !== undefined || this.active || this.stopped) return;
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
    const amount = Math.min(this.pending(), 32);
    this.active = (async () => {
      for (let i = 0; i < amount && !this.stopped; i++) await this.process();
    })();
    try {
      await this.active;
      this.retryMs = 25;
    } catch (error) {
      this.retryMs = Math.min(5000, this.retryMs * 2);
      throw error;
    } finally {
      this.active = undefined;
      if (this.pending()) this.wake(this.retryMs);
    }
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.interrupt();
    await this.active?.catch(() => {});
  }
}
