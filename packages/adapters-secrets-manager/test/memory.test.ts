import { it } from "vitest";
import type { SecretMaterial } from "@agentcontext/credential-management";
import { storageConformance } from "./conformance";

it("passes the same versioned storage contract with isolated in-memory test infrastructure",async () => {
  const versions = new Map<string,SecretMaterial>();
  await storageConformance("synthetic",{ async store(ref,material) { versions.set(ref.versionId,structuredClone(material)); } },
    { async readExact(ref) { const value = versions.get(ref.versionId); if (!value) throw Error("missing-version"); return structuredClone(value); } },
    { async inspect(ref) { return versions.has(ref.versionId) ? "present" : "unobserved"; } });
});
