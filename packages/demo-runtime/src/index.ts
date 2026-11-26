import {
  InMemoryLoginThrottle, InMemoryPlatformStore, SeededAgents, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import {
  AgentService, AuditService, AuthenticationService, GovernanceService, PolicyAuthorisationService, ResourceGrantService, UserService, WorkspaceService
} from "@agentcontext/application";
import {
  AgentDto, AuditEventDto, DemoScenario, DemoScenarioId, OrganisationDto, ResourceGrantDto, UserDto, WorkspaceDto, WorkspaceMembershipDto
} from "@agentcontext/contracts";
import type { AuditEvent } from "@agentcontext/domain";
import type { AccountRecord, Clock, DurableIdentityRepository, DurableIdentityState, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { demoGrants, demoMemberships, demoOrganisation, demoPassword, demoUsers, demoWorkspaces } from "./fixtures";

export * from "./browser-security";
export * from "./fixtures";

export class SystemClock implements Clock {
  now(): Date { return new Date(); }
}

export interface DemoRuntimeOptions {
  clock: Clock;
  hasher: PasswordHasher;
  tokens: SessionTokenProvider;
  bootstrapOwner?: AccountRecord;
  identities?: DurableIdentityRepository;
}

export type DemoScenarioIdType = (typeof DemoScenarioId.options)[number];
export const demoScenarios = [
  { id: "healthy", name: "Healthy organisation", description: "Explore the seeded organisation and its workspaces." },
  { id: "new-organisation", name: "New organisation", description: "Start with persistent identities and no workspaces." },
  { id: "restricted-user", name: "Restricted user", description: "Sign in as Taylor to explore restricted workspace and agent access." },
  { id: "suspended-account", name: "Suspended account", description: "Try signing in as the suspended demo user." },
  { id: "temporary-password", name: "Temporary-password login", description: "Sign in as the temporary demo user and replace the password." },
  { id: "cross-workspace-denial", name: "Cross-workspace denial", description: "Sign in as Jordan and try accessing a workspace without membership." },
  { id: "explicit-resource-denial", name: "Explicit resource denial", description: "Inspect Taylor's deny grant on Lambda Investigator." }
].map((scenario) => DemoScenario.parse(scenario));

const fixtureHashCache = new WeakMap<PasswordHasher, Promise<{ users: string[]; dummy: string }>>();

function fixtureHashes(hasher: PasswordHasher): Promise<{ users: string[]; dummy: string }> {
  const cached = fixtureHashCache.get(hasher);
  if (cached) return cached;
  const pending = Promise.all([
    Promise.all(demoUsers.map(() => hasher.hash(demoPassword))),
    hasher.hash("Synthetic-invalid-account-password!")
  ]).then(([users, dummy]) => ({ users, dummy })).catch((error: unknown) => {
    fixtureHashCache.delete(hasher);
    throw error;
  });
  fixtureHashCache.set(hasher, pending);
  return pending;
}

function seedEvent(id: string, workspaceId: string, resourceType: string, resourceId: string, scenario: DemoScenarioIdType): AuditEvent {
  return AuditEventDto.parse({
    id: `seed-${id}`, organisationId: demoOrganisation.id, workspaceId, actorId: null, action: "demo:seed",
    resourceType, resourceId, outcome: "success", requestId: `seed-${scenario}`,
    timestamp: demoOrganisation.createdAt, metadata: {}
  });
}

async function buildState(options: DemoRuntimeOptions, scenario: DemoScenarioIdType, repository: DurableIdentityRepository) {
  const snapshot = await repository.load();
  const identity = new InMemoryPlatformStore({ repository, snapshot });
  const agents = identity.agents;
  const ids = new SequentialIdGenerator(new Set(snapshot.accounts.map(({ user }) => user.id)));
  const audit = new AuditService(identity.audit, options.clock, ids);
  const organisation = OrganisationDto.parse(snapshot.organisation);
  if (!await identity.seedOrganisation(organisation)) throw new Error("Duplicate demo organisation");
  const passwordHashes = await fixtureHashes(options.hasher);
  const hashes = demoUsers.map((user, index) => {
    const passwordHash = passwordHashes.users[index];
    if (!passwordHash) throw new Error("Missing demo fixture password hash");
    return {
      user: UserDto.parse(user),
      credential: {
        userId: user.id, passwordHash,
        passwordChangedAt: user.createdAt, credentialVersion: 1
      }
    };
  });
  for (const account of snapshot.accounts) {
    UserDto.parse(account.user);
    if (!await identity.accounts.create(account)) throw new Error("Duplicate demo account");
  }
  if (!snapshot.accounts.some(({ user }) => user.organisationId === organisation.id &&
      user.organisationRole === "organisation-owner" && user.status === "active" && !user.mustChangePassword)) {
    throw new Error("Persistent identity has no active organisation owner");
  }
  for (const account of scenario === "new-organisation" ? [] : hashes) {
    if (await identity.accounts.findById(account.user.id) || await identity.accounts.findByEmail(account.user.email)) continue;
    if (!await identity.accounts.create(account)) throw new Error("Duplicate demo account");
  }
  for (const event of snapshot.ownershipAudit) await identity.audit.append(AuditEventDto.parse(event));
  const fallbackOwner = snapshot.accounts.find(({ user }) => user.organisationRole === "organisation-owner" &&
    user.status === "active" && !user.mustChangePassword);
  if (!fallbackOwner) throw new Error("Persistent identity has no active organisation owner");
  for (const fixture of scenario === "new-organisation" ? [] : demoWorkspaces) {
    const originalOwner = await identity.accounts.findById(fixture.createdBy);
    const usable = originalOwner?.user.status === "active" && !originalOwner.user.mustChangePassword;
    const workspace = WorkspaceDto.parse(usable ? fixture : { ...fixture, createdBy: fallbackOwner.user.id });
    const originalMembership = demoMemberships.find((member) => member.workspaceId === workspace.id &&
      member.userId === workspace.createdBy && member.role === "owner");
    const owner = originalMembership ?? {
      id: `membership-${workspace.id}-${workspace.createdBy}`, workspaceId: workspace.id, userId: workspace.createdBy,
      role: "owner" as const, status: "active" as const, createdBy: workspace.createdBy,
      createdAt: workspace.createdAt, updatedAt: workspace.updatedAt
    };
    const result = await identity.createWorkspace(workspace, WorkspaceMembershipDto.parse(owner), [
      seedEvent(workspace.id, workspace.id, "workspace", workspace.id, scenario)
    ], null);
    if (result !== "created") throw new Error(`Failed to seed workspace: ${result}`);
  }
  for (const agent of scenario === "new-organisation" ? [] : SeededAgents) {
    if (!await identity.seedAgent(AgentDto.parse(agent))) throw new Error("Duplicate demo agent");
  }
  for (const fixture of scenario === "new-organisation" ? [] : demoMemberships) {
    const membership = WorkspaceMembershipDto.parse(fixture);
    const workspace = demoWorkspaces.find((item) => item.id === membership.workspaceId);
    if (!workspace) throw new Error("Demo membership has no workspace");
    if (!await identity.accounts.findById(membership.userId) ||
        await identity.memberships.findByWorkspaceAndUser(membership.workspaceId, membership.userId)) continue;
    const result = await identity.addMember(membership, null, [
      seedEvent(membership.id, membership.workspaceId, "membership", membership.id, scenario)
    ], null);
    if (result !== "created") throw new Error(`Failed to seed membership: ${result}`);
  }
  for (const fixture of scenario === "new-organisation" ? [] : demoGrants) {
    const grant = ResourceGrantDto.parse(fixture);
    if (!(await agents.listByWorkspace(grant.workspaceId)).some((agent) => agent.id === grant.resourceId)) {
      throw new Error("Demo grant references a missing resource");
    }
    const result = await identity.addGrant(grant, seedEvent(grant.id, grant.workspaceId, "resource-grant", grant.id, scenario), null);
    if (result !== "created") throw new Error(`Failed to seed grant: ${result}`);
  }
  const authentication = new AuthenticationService({
    organisationId: organisation.id, dummyPasswordHash: passwordHashes.dummy, accounts: identity.accounts, sessions: identity.sessions,
    sessionCreation: identity, passwordRotation: identity, hasher: options.hasher, tokens: options.tokens,
    throttle: new InMemoryLoginThrottle(), audit, clock: options.clock, ids
  });
  const authorisation = new PolicyAuthorisationService({
    accounts: identity.accounts, organisations: identity.organisations, workspaces: identity.workspaces,
    memberships: identity.memberships, grants: identity.grants, access: identity.access, clock: options.clock, audit
  });
  const workspaces = new WorkspaceService({
    accounts: identity.accounts, workspaces: identity.workspaces, memberships: identity.memberships,
    transactions: identity, authorisation, hasher: options.hasher, tokens: options.tokens, clock: options.clock, ids, audit
  });
  const resourceGrants = new ResourceGrantService({
    agents, workspaces: identity.workspaces, grants: identity.grants, transactions: identity,
    authorisation, clock: options.clock, ids, audit
  });
  const agentService = new AgentService(agents, identity.workspaces, authorisation, ids, identity, audit);
  const users = new UserService({
    accounts: identity.accounts, authorisation, transactions: identity, hasher: options.hasher, tokens: options.tokens,
    clock: options.clock, audit
  });
  const governance = new GovernanceService({
    authorisation, accounts: identity.accounts, workspaces: identity.workspaces, memberships: identity.memberships,
    grants: identity.grants, audit: identity.audit
  });
  return { identity, agents, agentService, ids, audit, authentication, authorisation, workspaces, resourceGrants, users, governance };
}

export type DemoRuntimeState = Awaited<ReturnType<typeof buildState>>;

export async function createDemoRuntime(options: DemoRuntimeOptions) {
  const fixture = demoUsers[0];
  if (!fixture) throw new Error("Missing demo owner");
  const initialOwner = options.bootstrapOwner ?? {
    user: UserDto.parse(fixture),
    credential: {
      userId: fixture.id, passwordHash: (await fixtureHashes(options.hasher)).users[0] ?? "",
      passwordChangedAt: fixture.createdAt, credentialVersion: 1
    }
  };
  let memorySnapshot: DurableIdentityState = {
    organisation: demoOrganisation, accounts: [initialOwner], ownershipAudit: [AuditEventDto.parse({
      id: "owner-audit-1", organisationId: demoOrganisation.id, workspaceId: null,
      actorId: initialOwner.user.id, action: "organisation:bootstrap", resourceType: "user", resourceId: initialOwner.user.id,
      outcome: "success", requestId: "bootstrap", timestamp: initialOwner.user.createdAt, metadata: {}
    })]
  };
  const repository = options.identities ?? {
    load: async () => structuredClone(memorySnapshot),
    save: async (snapshot: DurableIdentityState) => { memorySnapshot = structuredClone(snapshot); }
  };
  let scenario: DemoScenarioIdType = "healthy";
  let state = await buildState(options, scenario, repository);
  let operationTail: Promise<void> = Promise.resolve();
  async function run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = operationTail;
    let release!: () => void;
    operationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { await repository.load(); return await operation(); } finally { release(); }
  }
  async function load(next: DemoScenarioIdType): Promise<void> {
    const nextState = await buildState(options, next, repository);
    state = nextState;
    scenario = next;
  }
  return {
    get state(): DemoRuntimeState { return state; },
    get scenario(): DemoScenarioIdType { return scenario; },
    run,
    load,
    async reset(): Promise<void> {
      await load(scenario);
    }
  };
}
