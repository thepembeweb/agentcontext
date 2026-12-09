import { describe, expect, it } from "vitest";
import { connectorValidity, defaultConnectorRestrictions, permitsIndependentJiraTaskCreation, type ConnectorGrant, type CredentialAuthority,
  type ConnectorUse, type OrganisationConnectorPolicy } from "./connector-governance";

const target = { capability: "cloudwatch:metrics", providerResourceId: "lambda-checkout", region: "eu-west-1" };
const credential: CredentialAuthority = { connectorId: "aws", ownership: { type: "workspace", workspaceId: "platform", organisationId: "org" },
  provider: "aws", authentication: "temporary-session", ownerId: "creator", version: 2, active: true, issuedAt: 0, expiresAt: 100, targets: [target] };
const grant: ConnectorGrant = { id: "grant", organisationId: "org", workspaceId: "platform", connectorId: "aws", provider: "aws",
  ownerId: "creator", principalId: "delegate", credentialVersion: 2, target, authorisation: { kind: "delegation", purposes: ["interactive", "background"] },
  createdAt: 1, expiresAt: 80, revokedAt: null, revision: 1 };
const use: ConnectorUse = { ...target, purpose: "interactive" };
const policy: OrganisationConnectorPolicy = { allowIndependentConnectors: true };
it("requires the exact Jira Task creation opt-in and preserves deny precedence", () => {
  const optedIn = { ...policy, allowIndependentJiraTaskCreation: true };
  expect(permitsIndependentJiraTaskCreation(policy)).toBe(false);
  expect(permitsIndependentJiraTaskCreation(optedIn)).toBe(true);
  expect(permitsIndependentJiraTaskCreation({ ...optedIn, allowIndependentConnectors: false })).toBe(false);
  for (const restrictions of [{ allowWrites: false }, { allowedProviders: ["confluence" as const] },
    { allowedAuthentication: ["atlassian-integration" as const] }]) {
    expect(permitsIndependentJiraTaskCreation({ ...optedIn, restrictions: { ...defaultConnectorRestrictions, ...restrictions } }))
      .toBe(false);
  }
});

describe("credential use intersection", () => {
  it.each<Partial<ConnectorGrant>>([{ workspaceId: "other" }, { organisationId: "other" }, { connectorId: "other" }, { provider: "jira" },
    { principalId: "other" }, { ownerId: "other" }, { credentialVersion: 1 }, { revokedAt: 9 }, { expiresAt: 10 }, { createdAt: 11 },
    { target: { ...target, region: "us-east-1" } }, { target: { ...target, capability: "lambda:configuration" } },
    { target: { ...target, providerResourceId: "other" } }])("denies a mismatched named grant %j", change => {
    expect(connectorValidity(credential, policy, "platform", "delegate", use, [{ ...grant, ...change }], 10)).toBeNull();
  });
  it("fails closed for a missing personal owner or mismatched provider identity", () => {
    expect(connectorValidity({ ...credential, ownerId: null }, policy, "platform", "creator", use, [], 10)).toBeNull();
    expect(connectorValidity({ ...credential, authentication: "managed-role" }, policy, "platform", "creator", use, [], 10)).toBeNull();
    expect(connectorValidity({ ...credential, provider: "jira" }, policy, "platform", "creator", use, [], 10)).toBeNull();
  });
  it("applies current organisation restrictions to existing grants and creators", () => {
    for (const restrictions of [{ allowedProviders: [] }, { allowedAuthentication: [] }, { maxPersonalLifetimeMs: 10 }]) {
      const narrowed = { ...policy, restrictions: { ...defaultConnectorRestrictions, ...restrictions } };
      for (const id of ["creator", "delegate"]) expect(connectorValidity(credential, narrowed, "platform", id, use, [grant], 10)).toBeNull();
    }
    expect(connectorValidity(credential, { allowIndependentConnectors: false }, "platform", "creator", use, [], 10)).toBeNull();
    expect(connectorValidity(credential, policy, "other", "creator", use, [], 10)).toBeNull();
    expect(connectorValidity(credential, { ...policy, restrictions: { ...defaultConnectorRestrictions, maxGrantLifetimeMs: 20 } },
      "platform", "delegate", use, [grant], 10)).toBeNull();
  });
  it("requires exact consent even for a creator and returns the earliest exclusive deadline", () => {
    const background = { ...use, purpose: "background" as const, agentProfileId: "agent", agentProfileVersionId: "v3", selectionRevision: 0, consentId: "consent", credentialVersion: 2 };
    const consent: ConnectorGrant = { ...grant, id: "consent", expiresAt: 90,
      authorisation: { kind: "background-consent", agentProfileId: "agent", agentProfileVersionId: "v3", selectionRevision: 0, delegationId: grant.id } };
    expect(connectorValidity(credential, policy, "platform", "creator", background, [], 10)).toBeNull();
    expect(connectorValidity(credential, policy, "platform", "delegate", background, [grant, consent], 10)).toBe(80);
    expect(connectorValidity(credential, policy, "platform", "delegate", background, [grant, consent], 80)).toBeNull();
    for (const mismatch of [{ consentId: "other" }, { credentialVersion: 3 }, { agentProfileVersionId: "v4" },
      { agentProfileId: "other" }, { region: "us-east-1" }, { capability: "lambda:configuration" }, { providerResourceId: "other" }]) {
      expect(connectorValidity(credential, policy, "platform", "delegate", { ...background, ...mismatch }, [grant, consent], 10)).toBeNull();
    }
    expect(connectorValidity(credential, policy, "platform", "delegate", background, [{ ...grant, id: "reissued" }, consent], 10)).toBeNull();
    expect(connectorValidity(credential, { ...policy, restrictions: { ...defaultConnectorRestrictions, allowBackground: false } },
      "platform", "delegate", background, [grant, consent], 10)).toBeNull();
  });
});
