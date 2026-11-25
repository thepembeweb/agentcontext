import { test } from "node:test";
import assert from "node:assert/strict";
import { dependencyErrors, sourceImports } from "./boundary-helpers.mjs";

test("validates dev dependencies even without runtime dependencies", () => {
  const errors = dependencyErrors("@agentcontext/domain", {
    devDependencies: { "@agentcontext/adapters-mock": "workspace:*" }
  }, new Set(["@agentcontext/adapters-mock"]), [], []);
  assert.match(errors.join("\n"), /may not have a development dependency/);
});

test("rejects external runtime dependencies in protected layers", () => {
  for (const name of ["@agentcontext/domain", "@agentcontext/application"]) {
    for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const errors = dependencyErrors(name, { [section]: { mongodb: "1" } }, new Set(), [], []);
      assert.match(errors.join("\n"), /external package mongodb/);
    }
  }
});

test("finds imports and ignores commented-out imports", () => {
  const imports = sourceImports("example.ts", `
    // import "mongodb";
    import type { A } from "@agentcontext/domain";
    export { b } from "fastify";
    import("node:fs");
    require("mongodb");
    import(name);
  `);
  assert.deepEqual(imports, ["@agentcontext/domain", "fastify", "node:fs", "mongodb", null]);
});
