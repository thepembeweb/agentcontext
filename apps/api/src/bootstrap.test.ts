import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBootstrap, loadBootstrap } from "./bootstrap";
import { ScryptPasswordHasher } from "./security";

describe("owner bootstrap persistence", () => {
  it("writes one securely hashed owner and refuses a concurrent replacement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcontext-bootstrap-"));
    const path = join(directory, "owner.json");
    const hasher = new ScryptPasswordHasher();
    const input = {
      email: " OWNER@EXAMPLE.TEST ", displayName: "Owner", password: "synthetic-bootstrap-password",
      path, clock: { now: () => new Date("2026-01-01T00:00:00.000Z") }, hasher
    };
    try {
      const results = await Promise.allSettled([createBootstrap(input), createBootstrap(input)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const contents = await readFile(path, "utf8");
      expect(contents).not.toContain(input.password);
      const owner = await loadBootstrap(path);
      expect(owner?.user).toMatchObject({ email: "owner@example.test", organisationRole: "organisation-owner" });
      expect(await hasher.verify(input.password, owner?.credential.passwordHash ?? "")).toBe(true);
      await writeFile(path, "{", "utf8");
      await expect(loadBootstrap(path)).rejects.toThrow("Bootstrap file is not valid JSON");
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("returns no owner only when the file is absent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcontext-bootstrap-"));
    try {
      expect(await loadBootstrap(join(directory, "missing.json"))).toBeNull();
    } finally {
      await rmdir(directory);
    }
  });
});
