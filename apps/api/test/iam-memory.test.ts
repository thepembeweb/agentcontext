import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { createBootstrap } from "../src/bootstrap";
import { buildServer } from "../src/server";
import { ScryptPasswordHasher } from "../src/security";
import { email,iamConformance,password } from "./iam-conformance";

it("runs the common IAM lifecycle through the simulated transport",async () => {
  const dir = await mkdtemp(join(tmpdir(),"ac-iam-conformance-")),path = join(dir,"identity.json");
  try {
    await createBootstrap({ path,email,displayName: "Operator",password,clock: { now: () => new Date() },hasher: new ScryptPasswordHasher() });
    const app = buildServer(undefined,{ identityPath: path });
    try { await iamConformance(app); } finally { await app.close(); }
  } finally { await rm(dir,{ recursive: true,force: true }); }
},30000);
