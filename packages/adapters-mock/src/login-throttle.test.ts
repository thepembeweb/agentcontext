import { describe, expect, it } from "vitest";
import { InMemoryLoginThrottle } from "./login-throttle";

describe("in-memory login throttle", () => {
  it("limits concurrent attempts per client and resets after the window", async () => {
    const throttle = new InMemoryLoginThrottle();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const attempts = await Promise.all(Array.from({ length: 6 }, () => throttle.consume("client", now)));
    expect(attempts.filter(Boolean)).toHaveLength(5);
    expect(await throttle.consume("other-client", now)).toBe(true);
    expect(await throttle.consume("client", new Date("2026-01-01T00:14:59.999Z"))).toBe(false);
    expect(await throttle.consume("client", new Date("2026-01-01T00:15:00.000Z"))).toBe(true);
  });

  it("fails closed when the clock moves backwards", async () => {
    const throttle = new InMemoryLoginThrottle();
    await throttle.consume("client", new Date("2026-01-01T00:01:00.000Z"));
    expect(await throttle.consume("client", new Date("2026-01-01T00:00:00.000Z"))).toBe(false);
    await expect(throttle.consume("", new Date())).rejects.toThrow();
  });
});
