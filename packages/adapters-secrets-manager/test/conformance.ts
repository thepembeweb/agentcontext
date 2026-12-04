import { randomBytes } from "node:crypto";
import { versionReference, type StorageProvider, type SecretWriter, type SecretReader, type SecretInspector } from "@agentcontext/credential-management";

/** Shared port contract. Failures contain only operation names. */
export async function storageConformance(organisationId: string,writer: SecretWriter,reader: SecretReader,inspector: SecretInspector,provider: StorageProvider = "aws-secrets-manager") {
  const binding = { organisationId,workspaceId: null,ownerId: null,connectorId: "conformance",originId: "fixture",
    provider: "github" as const,authentication: "github-installation" as const };
  const first = versionReference(binding,"first",provider), next = versionReference(binding,"second",provider);
  const value = () => ({ authentication: binding.authentication,privateKey: randomBytes(32).toString("hex") });
  const one = value(), two = value();
  await writer.store(first,one,true);
  await writer.store(next,two,false);
  for (const [ref,expected] of [[first,one],[next,two]] as const) {
    if (await inspector.inspect(ref) !== "present") throw Error("Version evidence missing");
    const actual = await reader.readExact(ref,binding.authentication);
    if (actual.authentication !== expected.authentication || actual.privateKey !== expected.privateKey) throw Error("Exact lookup failed");
  }
  if (await inspector.inspect(versionReference(binding,"unwritten",provider)) !== "unobserved") throw Error("Unexpected candidate");
  return first;
}
