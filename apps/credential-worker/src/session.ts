import { createHash } from "node:crypto";
import { IamState, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";

export const credentialSessionProof = z.object({
  sessionToken: z.string().regex(/^[\w-]{43}$/u), csrfToken: z.string().regex(/^[\w-]{43}$/u)
}).strict();
const readProof = credentialSessionProof.pick({ sessionToken: true });

export async function credentialActor(runtime: MongoInfrastructure, clock: Clock, organisationId: string, workspaceId: string,
  proof: z.input<typeof credentialSessionProof>) {
  const parsed = credentialSessionProof.safeParse(proof);
  if (!parsed.success) throw new SecretFailure("access-denied");
  return verifySession(runtime,clock,organisationId,workspaceId,parsed.data);
}

export async function credentialReadActor(runtime: MongoInfrastructure,clock: Clock,organisationId: string,workspaceId: string,
  proof: z.input<typeof readProof>) {
  const parsed = readProof.safeParse(proof);
  if (!parsed.success) throw new SecretFailure("access-denied");
  return verifySession(runtime,clock,organisationId,workspaceId,parsed.data);
}

async function verifySession(runtime: MongoInfrastructure,clock: Clock,organisationId: string,workspaceId: string,
  proof: { sessionToken: string; csrfToken?: string }) {
  const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
  const session = await runtime.transaction("credential-operator-session",tx => new IamState(tx,organisationId)
    .session({ secretHash: hash(proof.sessionToken),...(proof.csrfToken && { csrfSecretHash: hash(proof.csrfToken) }) },clock.now()));
  if (!session) throw new SecretFailure("access-denied");
  return { organisationId, workspaceId, principalId: session.userId, sessionId: session.id };
}
