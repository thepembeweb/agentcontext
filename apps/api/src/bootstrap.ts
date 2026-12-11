import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { AuditEventDto, OrganisationDto, UserDto } from "@agentcontext/contracts";
import { demoOrganisation, demoOrganisationId, demoUsers } from "@agentcontext/demo-runtime";
import type { AccountRecord, Clock, DurableIdentityRepository, DurableIdentityState, PasswordHasher } from "@agentcontext/ports";

const credentialSchema = z.object({
  userId: z.literal("user-olivia"),
  passwordHash: z.string().regex(/^scrypt\$32768\$8\$3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/),
  passwordChangedAt: TimestampDto,
  credentialVersion: z.number().int().positive().safe()
}).strict();
const bootstrapSchema = z.object({
  user: UserDto.refine((user) => user.id === "user-olivia" && user.organisationId === demoOrganisationId &&
    user.organisationRole === "organisation-owner" && user.status === "active" && !user.mustChangePassword &&
    user.email === user.email.trim().toLowerCase()),
  credential: credentialSchema
}).strict();
const accountSchema = z.object({
  user: UserDto.refine((user) => user.organisationId === demoOrganisationId && user.email === user.email.trim().toLowerCase()),
  credential: credentialSchema.extend({ userId: z.string().min(1) })
}).strict().refine((account) => account.user.id === account.credential.userId);
function validOwnershipMetadata(metadata: Record<string, string | number | boolean | null>): boolean {
  return Object.entries(metadata).every(([key, value]) => {
    if (key === "organisationRole" || key === "previousOrganisationRole") {
      return UserDto.shape.organisationRole.options.some((role) => role === value);
    }
    if (key === "status" || key === "previousStatus") return UserDto.shape.status.options.some((status) => status === value);
    return false;
  });
}
function validConnectorPolicyMetadata(metadata: Record<string, string | number | boolean | null>): boolean {
  const revision = metadata.connectorAccessRevision;
  return Object.keys(metadata).every(key => ["previousAllowIndependentConnectors", "allowIndependentConnectors", "allowIndependentJiraTaskCreation", "connectorAccessRevision"].includes(key)) &&
    (revision === undefined || (typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0)) &&
    typeof metadata.previousAllowIndependentConnectors === "boolean" &&
    typeof metadata.allowIndependentConnectors === "boolean";
}
function validPublicationPolicyMetadata(metadata: Record<string, string | number | boolean | null>): boolean {
  return Object.keys(metadata).length === 2 && typeof metadata.previousRequireIndependentReview === "boolean" &&
    typeof metadata.requireIndependentReview === "boolean";
}
const identitySchema = z.object({
  version: z.literal(1),
  organisation: OrganisationDto.refine((organisation) => organisation.id === demoOrganisationId && organisation.status === "active"),
  accounts: z.array(accountSchema).min(1),
  ownershipAudit: z.array(AuditEventDto)
}).strict().superRefine((snapshot, context) => {
  const ids = snapshot.accounts.map(({ user }) => user.id);
  const emails = snapshot.accounts.map(({ user }) => user.email);
  const auditIds = snapshot.ownershipAudit.map((event) => event.id);
  if (new Set(ids).size !== ids.length || new Set(emails).size !== emails.length ||
      !ids.includes("user-olivia") || new Set(auditIds).size !== auditIds.length ||
      !snapshot.accounts.some(({ user }) => user.organisationRole === "organisation-owner" &&
        user.status === "active" && !user.mustChangePassword) ||
      snapshot.ownershipAudit.some((event, index) => event.id !== `owner-audit-${index + 1}` ||
        event.organisationId !== snapshot.organisation.id ||
        event.workspaceId !== null ||
        !(event.action === "organisation:connector-policy:update"
          ? event.resourceType === "organisation" && event.resourceId === snapshot.organisation.id &&
            event.outcome === "success" && validConnectorPolicyMetadata(event.metadata)
          : event.action === "organisation:publication-policy:update"
            ? event.resourceType === "organisation" && event.resourceId === snapshot.organisation.id &&
              event.outcome === "success" && validPublicationPolicyMetadata(event.metadata)
          : (event.action === "user:update" || (index === 0 && event.action === "organisation:bootstrap")) &&
            event.resourceType === "user" && validOwnershipMetadata(event.metadata)))) {
    context.addIssue({ code: "custom", message: "Invalid durable identity invariants" });
  }
});

export const QaInitializationId = z.guid();

const qaIdentityEnvelope = z.object({
  qaIdentityVersion: z.literal(1),
  initializationId: QaInitializationId,
  identity: z.unknown()
}).strict();

function serializeIdentity(identity: unknown, qaInitializationId?: string): string {
  const value = qaInitializationId === undefined ? identity :
    qaIdentityEnvelope.parse({ qaIdentityVersion: 1, initializationId: qaInitializationId, identity });
  return JSON.stringify(value) + "\n";
}

function parseIdentity(contents: string, qaInitializationId?: string): DurableIdentityState {
  let parsed: unknown;
  try { parsed = JSON.parse(contents) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error("Bootstrap file is not valid JSON", { cause: error });
    throw error;
  }
  if (qaInitializationId !== undefined) {
    const envelope = qaIdentityEnvelope.safeParse(parsed);
    if (!envelope.success || envelope.data.initializationId !== qaInitializationId) {
      throw new Error("QA identity initialization binding does not match the namespace");
    }
    parsed = envelope.data.identity;
  }
  const legacy = bootstrapSchema.safeParse(parsed);
  if (legacy.success) {
    if (demoUsers.some((user) => user.id !== legacy.data.user.id && user.email === legacy.data.user.email)) {
      throw new Error("Bootstrap owner email conflicts with a demo user");
    }
    return {
      organisation: demoOrganisation, accounts: [legacy.data], ownershipAudit: [AuditEventDto.parse({
        id: "owner-audit-1", organisationId: demoOrganisationId, workspaceId: null,
        actorId: legacy.data.user.id, action: "organisation:bootstrap", resourceType: "user", resourceId: legacy.data.user.id,
        outcome: "success", requestId: "bootstrap", timestamp: legacy.data.user.createdAt, metadata: {}
      })]
    };
  }
  const legacyIdentity = z.object({
    version: z.literal(1), organisation: OrganisationDto.partial({ connectorPolicy: true, publicationPolicy: true })
  }).passthrough().safeParse(parsed);
  const candidate = legacyIdentity.success ? {
    ...legacyIdentity.data, organisation: { ...legacyIdentity.data.organisation,
      connectorPolicy: legacyIdentity.data.organisation.connectorPolicy ?? { allowIndependentConnectors: true },
      publicationPolicy: legacyIdentity.data.organisation.publicationPolicy ?? { requireIndependentReview: false } }
  } : parsed;
  const result = identitySchema.safeParse(candidate);
  if (!result.success) throw new Error("Identity file has invalid persistent identity state");
  return { organisation: result.data.organisation, accounts: result.data.accounts, ownershipAudit: result.data.ownershipAudit };
}

export function bootstrapPath(): string {
  const configured = process.env.AGENTCONTEXT_BOOTSTRAP_PATH;
  return configured ? resolve(configured) : join(homedir(), ".agentcontext", "bootstrap.json");
}

/** One complete legacy snapshot. The file-backed writer publishes by atomic rename. */
export async function readBootstrapIdentity(path: string, qaInitializationId?: string): Promise<DurableIdentityState> {
  return parseIdentity(await readFile(path,"utf8"), qaInitializationId);
}

export async function loadBootstrap(path = bootstrapPath()): Promise<AccountRecord | null> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const snapshot = parseIdentity(contents);
  const owner = snapshot.accounts.find(({ user }) => user.id === "user-olivia");
  if (!owner) throw new Error("Bootstrap owner is missing");
  if (demoUsers.some((user) => user.id !== "user-olivia" && user.email === owner.user.email)) {
    throw new Error("Bootstrap owner email conflicts with a demo user");
  }
  return owner;
}

export async function openIdentityStore(path = bootstrapPath(), qaInitializationId?: string): Promise<DurableIdentityRepository & { close(): Promise<void> }> {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const lock = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await lock.writeFile(token, "utf8");
    await lock.sync();
    let contents: string;
    try { contents = await readFile(path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new Error("Persistent identity is missing; run pnpm auth:bootstrap", { cause: error });
      }
      throw error;
    }
    let snapshot = parseIdentity(contents, qaInitializationId);
    let closed = false;
    async function verifyLock(): Promise<void> {
      if (closed) throw new Error("Identity repository is closed");
      if (await readFile(lockPath, "utf8") !== token) throw new Error("Identity repository lock was modified externally");
    }
    async function verify(): Promise<void> {
      await verifyLock();
      if (await readFile(path, "utf8") !== contents) {
        throw new Error("Persistent identity was modified externally");
      }
    }
    return {
      async load() {
        await verify();
        return structuredClone(snapshot);
      },
      async save(next) {
        const valid = identitySchema.parse({ version: 1, ...next });
        await verify();
        const temporary = `${path}.${randomUUID()}.tmp`;
        const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        let renamed = false;
        try {
          const replacement = serializeIdentity(valid, qaInitializationId);
          await file.writeFile(replacement, "utf8");
          await file.sync();
          await file.close();
          await verify();
          await rename(temporary, path);
          renamed = true;
          contents = replacement;
          snapshot = { organisation: valid.organisation, accounts: valid.accounts, ownershipAudit: valid.ownershipAudit };
        } finally {
          if (!renamed) {
            await file.close();
            await unlink(temporary);
          }
        }
      },
      async close() {
        if (closed) return;
        await verifyLock();
        closed = true;
        await lock.close();
        await unlink(lockPath);
      }
    };
  } catch (error) {
    await lock.close();
    await unlink(lockPath);
    throw error;
  }
}

export async function createBootstrap(input: {
  email: string; displayName: string; password: string; path: string; clock: Clock; hasher: PasswordHasher;
  qaInitializationId?: string
}): Promise<void> {
  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  if (input.password.length < 12 || input.password.length > 128) {
    throw new Error("Password must contain 12 to 128 characters");
  }
  if (demoUsers.some((user) => user.id !== "user-olivia" && user.email === email)) {
    throw new Error("Bootstrap owner email conflicts with a demo user");
  }
  const timestamp = input.clock.now().toISOString();
  const user = UserDto.parse({
    id: "user-olivia", organisationId: demoOrganisationId, organisationRole: "organisation-owner",
    email, displayName, status: "active", mustChangePassword: false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  });
  const credential = {
    userId: user.id, passwordHash: await input.hasher.hash(input.password), passwordChangedAt: timestamp, credentialVersion: 1
  };
  const record = bootstrapSchema.parse({ user, credential });
  await mkdir(dirname(input.path), { recursive: true, mode: 0o700 });
  const file = await open(input.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await file.writeFile(serializeIdentity(record, input.qaInitializationId), "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}
