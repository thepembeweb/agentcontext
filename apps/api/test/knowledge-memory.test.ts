import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { createBootstrap } from "../src/bootstrap";
import { buildServer } from "../src/server";
import { ScryptPasswordHasher } from "../src/security";
import { email,password } from "./iam-conformance";
import { knowledgeConformance } from "./knowledge-conformance";

it("preserves the shared knowledge lifecycle on the simulated server",async () => {
  const dir = await mkdtemp(join(tmpdir(),"ac-m63-memory-")), path = join(dir,"identity.json");
  try {
    await createBootstrap({ path,email,displayName: "Operator",password,clock: { now: () => new Date() },hasher: new ScryptPasswordHasher() });
    const app = buildServer(undefined,{ identityPath: path });
    try { await knowledgeConformance(app); } finally { await app.close(); }
  } finally { await rm(dir,{ recursive: true,force: true }); }
},30000);
