import { randomBytes } from "node:crypto";
import { afterEach,expect,it,vi } from "vitest";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { versionReference } from "@agentcontext/credential-management";
import { secretAdministration,secretInspection,secretResolution,secretRetirement,type Settings } from "./index";

// Select the promise overload of the SDK for command-boundary observation.
const sender = SecretsManagerClient.prototype as unknown as { send(command: { input: unknown }): Promise<unknown> };
const settings: Settings = { mode: "local-test",environment: "test",account: "123456789012",region: "us-east-1" };
const ref = versionReference({ organisationId: "org",workspaceId: null,ownerId: null,provider: "github",
  authentication: "github-installation",connectorId: "c",originId: "installation" },"create");
const name = "agentcontext/test/"+Buffer.from("org").toString("hex")+"/"+ref.credentialId;
const receipt = { Name: name,ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:"+name+"-abcd12",VersionId: ref.versionId };
const material = { authentication: "github-installation" as const,privateKey: randomBytes(24).toString("hex") };
afterEach(() => vi.restoreAllMocks());
it("uses stable version IDs, a pinned replacement stage and exact retrieval",async () => {
  const send = vi.spyOn(sender,"send").mockResolvedValue(receipt);
  const writer = secretAdministration(settings), reader = secretResolution(settings);
  try {
    await writer.store(ref,material,true); await writer.store(ref,material,false);
    expect(send.mock.calls.map(c => c[0].constructor.name)).toEqual(["CreateSecretCommand","PutSecretValueCommand"]);
    expect(send.mock.calls[1]?.[0].input).toMatchObject({ ClientRequestToken: ref.versionId,VersionStages: ["ac-"+ref.versionId] });
    send.mockResolvedValueOnce({ ...receipt,SecretString: JSON.stringify(material) });
    await expect(reader.readExact(ref,material.authentication)).resolves.toEqual(material);
    expect(send.mock.calls[2]?.[0].input).toEqual({ SecretId: name,VersionId: ref.versionId });
  } finally { writer.close(); reader.close(); }
});
it.each(["wrong-account","wrong-name","wrong-version","oversize","malformed","extra"])("rejects %s without provider payloads",async fault => {
  const reader = secretResolution(settings), bad = { ...receipt,SecretString: JSON.stringify(material) };
  if (fault === "wrong-account") bad.ARN = bad.ARN.replace("123456789012","111111111111");
  if (fault === "wrong-name") bad.Name += "x";
  if (fault === "wrong-version") bad.VersionId = "wrong";
  if (fault === "oversize") bad.SecretString = "x".repeat(32769);
  if (fault === "malformed") bad.SecretString = material.privateKey;
  if (fault === "extra") bad.SecretString = JSON.stringify({ ...material,unexpected: true });
  vi.spyOn(sender,"send").mockResolvedValue(bad);
  try { await expect(reader.readExact(ref,material.authentication)).rejects.toThrow(/^unsupported-state$/u); }
  finally { reader.close(); }
});
it("preserves unknown writes and denies unsafe endpoint configuration",async () => {
  const writer = secretAdministration(settings);
  vi.spyOn(sender,"send").mockRejectedValue(Error(material.privateKey));
  try { await expect(writer.store(ref,material,true)).rejects.toThrow(/^unknown-outcome$/u); }
  finally { writer.close(); }
  expect(() => secretInspection({ ...settings,environment: "production" })).toThrow("invalid-configuration");
});

it("refuses to delete an object recreated under the original name",async () => {
  const retirement = secretRetirement(settings);
  const send = vi.spyOn(sender,"send").mockResolvedValue({ ...receipt,VersionIdsToStages: { ["a".repeat(64)]: ["AWSCURRENT"] } });
  try {
    await expect(retirement.scheduleDeletion(ref)).rejects.toThrow("unsupported-state");
    expect(send.mock.calls.map(c => c[0].constructor.name)).toEqual(["DescribeSecretCommand"]);
  } finally { retirement.close(); }
});
