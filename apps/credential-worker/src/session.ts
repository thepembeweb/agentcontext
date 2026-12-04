import { createHash } from "node:crypto";
import { IamState, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";

export const credentialSessionProof = z.object({
  sessionToken: z.string().regex(/^[\w-]{43}$/u), csrfToken: z.string().regex(/^[\w-]{43}$/u)
}).strict();

export async function credentialActor(runtime: MongoInfrastructure, clock: Clock, organisationId: string, workspaceId: string,
  proof: z.input<typeof credentialSessionProof>) {
  const parsed = credentialSessionProof.safeParse(proof);
  if (!parsed.success) throw new SecretFailure("access-denied");
  const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
  const session = await runtime.transaction("credential-operator-session",tx => new IamState(tx,organisationId)
    .session({ secretHash: hash(parsed.data.sessionToken),csrfSecretHash: hash(parsed.data.csrfToken) },clock.now()));
  if (!session) throw new SecretFailure("access-denied");
  return { organisationId, workspaceId, principalId: session.userId, sessionId: session.id };
}
