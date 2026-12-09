import type { Connector } from "./knowledge-resources";

export const governanceProviders = ["aws", "github", "jira", "confluence"] as const;
export const authenticationCategories = ["managed-role", "workspace-role", "temporary-session", "github-installation",
  "github-fine-grained-token", "atlassian-integration", "atlassian-delegated-oauth"] as const;
export const connectorPurposes = ["interactive", "derived-read", "background"] as const;
export type GovernanceProvider = typeof governanceProviders[number];
export type AuthenticationCategory = typeof authenticationCategories[number];
export type ConnectorPurpose = typeof connectorPurposes[number];
export interface ConnectorRestrictions {
  allowedProviders: GovernanceProvider[];
  allowedAuthentication: AuthenticationCategory[];
  allowWrites: boolean;
  allowBackground: boolean;
  maxPersonalLifetimeMs: number;
  maxGrantLifetimeMs: number;
}
export const defaultConnectorRestrictions: ConnectorRestrictions = {
  allowedProviders: [...governanceProviders], allowedAuthentication: [...authenticationCategories],
  allowWrites: true, allowBackground: true, maxPersonalLifetimeMs: 90 * 86400000, maxGrantLifetimeMs: 30 * 86400000
};
export type OrganisationConnectorPolicy = {
  allowIndependentConnectors: boolean;
  allowIndependentJiraTaskCreation?: boolean | undefined;
  restrictions?: ConnectorRestrictions | undefined;
  revision?: number | undefined;
};
export interface ConnectorTarget {
  providerResourceId: string;
  capability: string;
  region: string | null;
}
export interface ConnectorUse extends ConnectorTarget {
  purpose: ConnectorPurpose;
  agentProfileId?: string | undefined;
  agentProfileVersionId?: string | undefined;
  selectionRevision?: number | undefined;
  consentId?: string | undefined;
  credentialVersion?: number | undefined;
}
export interface CredentialAuthority {
  connectorId: string;
  ownership: Connector["ownership"];
  ownerId: string | null;
  provider: GovernanceProvider;
  authentication: AuthenticationCategory;
  version: number;
  active: boolean;
  /** Accepted M2 offline history rule for a disabled local configuration. Independent credential revocation still wins. */
  historicalRead?: boolean;
  issuedAt: number;
  expiresAt: number | null;
  targets: readonly ConnectorTarget[];
}
export interface ConnectorGrant {
  id: string;
  organisationId: string;
  workspaceId: string;
  connectorId: string;
  provider: GovernanceProvider;
  ownerId: string;
  credentialVersion: number;
  principalId: string;
  target: ConnectorTarget;
  authorisation: { kind: "delegation"; purposes: ConnectorPurpose[] } | {
    kind: "background-consent"; agentProfileId: string; agentProfileVersionId: string; selectionRevision: number; delegationId: string | null
  };
  createdAt: number;
  expiresAt: number;
  revision: number;
  revokedAt: number | null;
}
export function sourceAuthentication(provider: Connector["provider"], personal: boolean): AuthenticationCategory {
  if (provider === "github") return personal ? "github-fine-grained-token" : "github-installation";
  return personal ? "atlassian-delegated-oauth" : "atlassian-integration";
}
export function permitsCredential(policy: OrganisationConnectorPolicy, provider: GovernanceProvider, auth: AuthenticationCategory, independent: boolean) {
  const rules = policy.restrictions ?? defaultConnectorRestrictions;
  return (!independent || policy.allowIndependentConnectors) && rules.allowedProviders.includes(provider) && rules.allowedAuthentication.includes(auth);
}
function credentialIdentityMatches(credential: CredentialAuthority) {
  const independent = credential.ownership.type === "workspace";
  const provider = credential.provider;
  if (provider === "aws" && credential.authentication === "workspace-role") return independent && credential.ownerId === null;
  const expected = provider === "aws" ? (independent ? "temporary-session" : "managed-role") : sourceAuthentication(provider, independent);
  return credential.authentication === expected && (independent ? !!credential.ownerId : credential.ownerId === null);
}
export function sameConnectorTarget(a: ConnectorTarget, b: ConnectorTarget) {
  return a.providerResourceId === b.providerResourceId && a.capability === b.capability && a.region === b.region;
}
export const credentialStatuses = ["active", "retired", "expired", "policy-blocked", "provider-unavailable"] as const;
export const grantStatuses = ["active", "expired", "revoked", "obsolete-version", "policy-blocked", "coverage-unavailable",
  "profile-unavailable"] as const;
export type EffectiveConnectorGrant = ConnectorGrant & { effectiveStatus: typeof grantStatuses[number]; effectivePurposes: ConnectorPurpose[] };

export function permitsIndependentJiraTaskCreation(policy: OrganisationConnectorPolicy): boolean {
  return policy.allowIndependentJiraTaskCreation === true && policy.restrictions?.allowWrites !== false &&
    permitsCredential(policy, "jira", "atlassian-delegated-oauth", true);
}

export function credentialExpiry(credential: CredentialAuthority, policy: OrganisationConnectorPolicy) {
  const rules = policy.restrictions ?? defaultConnectorRestrictions;
  return Math.min(credential.expiresAt ?? Infinity, credential.ownerId === null ? Infinity : credential.issuedAt + rules.maxPersonalLifetimeMs);
}
export function credentialStatus(c: CredentialAuthority, policy: OrganisationConnectorPolicy, retired: boolean, now: number): typeof credentialStatuses[number] {
  if (retired) return "retired";
  if (now >= credentialExpiry(c, policy)) return "expired";
  if (!permitsCredential(policy, c.provider, c.authentication, c.ownership.type === "workspace")) return "policy-blocked";
  if (!credentialIdentityMatches(c) || !c.active || !c.targets.length) return "provider-unavailable";
  if (policy.restrictions?.allowWrites === false && c.targets.every(t => t.capability === "jira:issue:create")) return "policy-blocked";
  return "active";
}
/** Directory supplies only verified inventory intersected with the exact workspace share.
 * Membership and IAM are checked by the caller, including the personal owner's eligibility. */
export function connectorAuthorityEvidence(credential: CredentialAuthority, policy: OrganisationConnectorPolicy, workspaceId: string,
  principalId: string, use: ConnectorUse, grants: readonly ConnectorGrant[], now: number) {
  const personal = credential.ownerId !== null;
  const local = credential.ownership.type === "workspace";
  const rules = policy.restrictions ?? defaultConnectorRestrictions;
  const end = credentialExpiry(credential, policy);
  if (!credentialIdentityMatches(credential) || (credential.ownership.type === "workspace" && credential.ownership.workspaceId !== workspaceId) || !Number.isFinite(now) || !(now < end) || (!credential.active && !(credential.historicalRead && use.purpose === "derived-read")) ||
      !permitsCredential(policy, credential.provider, credential.authentication, local) ||
      (use.credentialVersion !== undefined && use.credentialVersion !== credential.version) ||
      (use.purpose === "background" && (!rules.allowBackground || !use.agentProfileId || !use.agentProfileVersionId || !use.consentId ||
        !Number.isSafeInteger(use.selectionRevision) || use.credentialVersion !== credential.version)) ||
      (use.capability === "jira:issue:create" && !rules.allowWrites) ||
      !credential.targets.some(row => sameConnectorTarget(row, use))) return null;
  const applicable = grants.filter(g => g.organisationId === credential.ownership.organisationId && g.workspaceId === workspaceId &&
    g.connectorId === credential.connectorId && g.credentialVersion === credential.version && g.provider === credential.provider &&
    (!personal || g.ownerId === credential.ownerId) && g.principalId === principalId && g.revokedAt === null &&
    now >= g.createdAt && now < g.expiresAt && g.expiresAt - g.createdAt <= rules.maxGrantLifetimeMs && sameConnectorTarget(g.target, use));
  let consent: ConnectorGrant | undefined;
  if (use.purpose === "background") {
    consent = applicable.find(g => g.id === use.consentId && g.authorisation.kind === "background-consent" &&
      g.authorisation.agentProfileId === use.agentProfileId && g.authorisation.agentProfileVersionId === use.agentProfileVersionId &&
      g.authorisation.selectionRevision === use.selectionRevision);
    if (!consent) return null;
  }
  const delegated = personal && principalId !== credential.ownerId;
  const pin = consent?.authorisation.kind === "background-consent" ? consent.authorisation.delegationId : null;
  if (consent && delegated !== !!pin) return null;
  // The longest applicable delegation establishes the effective validity boundary.
  let delegation: ConnectorGrant | undefined;
  if (delegated) {
    for (const g of applicable) {
      if ((!consent || g.id === pin) && g.authorisation.kind === "delegation" && g.authorisation.purposes.includes(use.purpose) &&
          (!delegation || g.expiresAt > delegation.expiresAt)) delegation = g;
    }
    if (!delegation) return null;
  }
  const deadline = Math.min(end, delegation?.expiresAt ?? Infinity, consent?.expiresAt ?? Infinity);
  return now < deadline ? { deadline, delegationId: delegation?.id ?? null, consentId: consent?.id ?? null } : null;
}

export function connectorValidity(...args: Parameters<typeof connectorAuthorityEvidence>): number | null {
  return connectorAuthorityEvidence(...args)?.deadline ?? null;
}

/** Called only for a currently visible recipient and target. A delegation contributes purposes to an operation's authority check. */
export function projectConnectorGrant(grant: ConnectorGrant, credential: CredentialAuthority, policy: OrganisationConnectorPolicy,
  grants: readonly ConnectorGrant[], now: number, profileEligible: boolean): EffectiveConnectorGrant {
  const result = (effectiveStatus: EffectiveConnectorGrant["effectiveStatus"], effectivePurposes: ConnectorPurpose[] = []) =>
    ({ ...grant, effectiveStatus, effectivePurposes });
  if (grant.revokedAt !== null) return result("revoked");
  if (grant.credentialVersion !== credential.version) return result("obsolete-version");
  if (now >= grant.expiresAt) return result("expired");
  const rules = policy.restrictions ?? defaultConnectorRestrictions;
  if (grant.expiresAt - grant.createdAt > rules.maxGrantLifetimeMs) return result("policy-blocked");
  const auth = grant.authorisation;
  if (auth.kind === "delegation") {
    const purposes = auth.purposes.filter(p => p !== "background" || rules.allowBackground);
    return purposes.length ? result("active", purposes) : result("policy-blocked");
  }
  if (!rules.allowBackground) return result("policy-blocked");
  if (!profileEligible) return result("profile-unavailable");
  const use = { ...grant.target, ...auth, consentId: grant.id, credentialVersion: grant.credentialVersion, purpose: "background" as const };
  return connectorValidity(credential, policy, grant.workspaceId, grant.principalId, use, grants, now) === null
    ? result("coverage-unavailable") : result("active", ["background"]);
}
