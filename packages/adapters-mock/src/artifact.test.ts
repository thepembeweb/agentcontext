import { expect, it } from "vitest";
import { sha256 } from "@agentcontext/domain";
import { InMemoryArtifactStorage } from "./artifact";

it("publishes verified bytes once and invalidates held reads across a generation change", async () => {
  let active = true;
  const store = new InMemoryArtifactStorage(() => active);
  const text = '{"metric":"Errors"}', artifactId = "artifact-" + "a".repeat(64);
  const ref = { artifactId, version: 1, digest: await sha256(text), size: text.length, storageRef: artifactId + "/1" };
  const publish = await store.prepare(ref, text);
  expect(await store.read(ref)).toBeNull();
  expect(publish()).toBe("committed");
  expect(publish()).toBe("conflict");
  expect(await store.read({ ...ref, digest: "0".repeat(64) })).toBeNull();
  expect(await store.read({ ...ref, storageRef: "elsewhere" })).toBeNull();
  expect((await store.prepare({ ...ref, size: 1 }, text))()).toBe("integrity");
  const read = await store.read(ref);
  expect(read?.text).toBe(text);
  active = false;
  expect(read?.current()).toBe(false);
  expect(await store.read(ref)).toBeNull();
});
