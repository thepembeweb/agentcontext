import { expect, it } from "vitest";
import { AtlassianTokenCache } from "./token-cache";

it("bounds protected custody and discards the oldest token without exposing cache metadata", () => {
  const cache = new AtlassianTokenCache({ now: () => new Date(0) });
  const token = { accessToken: "synthetic-access", expiresAt: 1000 };
  for (let index = 0; index < 65; index++) cache.remember(String(index), token, "connector", "version");
  expect(cache.get("0")).toBeUndefined();
  expect(cache.get("1")).toEqual(token);
  expect(cache.get("64")).toEqual(token);
});

it("expires at equality and invalidates only the specified credential version or connector", () => {
  let time = 9;
  const cache = new AtlassianTokenCache({ now: () => new Date(time) });
  const token = { accessToken: "synthetic-access", expiresAt: 10 };
  cache.remember("old", token, "connector", "old");
  cache.remember("new", token, "connector", "new");
  cache.remember("unrelated", { ...token, expiresAt: 11 }, "unrelated", "version");
  cache.invalidate("connector", "old");
  expect(cache.get("old")).toBeUndefined();
  expect(cache.get("new")).toEqual(token);
  time = 10;
  expect(cache.get("new")).toBeUndefined();
  cache.invalidate("connector");
  expect(cache.get("unrelated")).toBeDefined();
  cache.invalidate();
  expect(cache.get("unrelated")).toBeUndefined();
});
