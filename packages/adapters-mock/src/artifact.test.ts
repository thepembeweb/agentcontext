import { expect, it } from "vitest";
import { artifactLimits, sha256 } from "@agentcontext/domain";
import { InMemoryArtifactStorage } from "./artifact";

it("enforces per-version and total UTF-8 byte capacity and rejects sensitive structured content", async () => {
  const store = new InMemoryArtifactStorage(() => true);
  async function prepare(text: string, n: number) {
    const artifactId = "artifact-" + String(n).padStart(64,"0");
    return store.prepare({ artifactId, version:1, storageRef:artifactId+"/1", size:new TextEncoder().encode(text).length, digest:await sha256(text) }, text);
  }
  expect((await prepare(JSON.stringify("AC_CANARY_ORIGINAL_SECRET"), 1))(() => true)).toBe("integrity");
  const big = JSON.stringify("x".repeat(artifactLimits.contentBytes - 2));
  expect((await prepare(big+" ", 1))(() => true)).toBe("integrity");
  const count = Math.floor(artifactLimits.totalBytes / artifactLimits.contentBytes);
  for (let i=0; i<count; i++) expect((await prepare(big,i))(() => true)).toBe("committed");
  expect((await prepare(big,count))(() => true)).toBe("full");
});

it("publishes verified bytes once and invalidates held reads across a generation change", async () => {
  let active = true;
  const store = new InMemoryArtifactStorage(() => active);
  const text = '{"metric":"Errors"}', artifactId = "artifact-" + "a".repeat(64);
  const ref = { artifactId, version: 1, digest: await sha256(text), size: text.length, storageRef: artifactId + "/1" };
  const publish = await store.prepare(ref, text);
  expect((await store.read(ref)).status).toBe("unavailable");
  expect(publish(() => false)).toBe("unavailable");
  expect(() => publish(() => { throw Error("Metadata failure"); })).toThrow();
  expect((await store.read(ref)).status).toBe("unavailable");
  expect(publish(() => true)).toBe("committed");
  expect(publish(() => true)).toBe("conflict");
  expect((await store.read({ ...ref, digest: "0".repeat(64) })).status).toBe("integrity");
  expect((await store.read({ ...ref, storageRef: "elsewhere" })).status).toBe("unavailable");
  expect((await store.prepare({ ...ref, size: 1 }, text))(() => true)).toBe("integrity");
  const read = await store.read(ref);
  if (read.status !== "available") throw Error("Missing bytes");
  expect(read.text).toBe(text);
  active = false;
  expect(read.current()).toBe(false);
  expect((await store.read(ref)).status).toBe("unavailable");
});
