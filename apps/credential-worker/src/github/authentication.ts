import { createPrivateKey, sign } from "node:crypto";
import { materialSchema, type SecretMaterial } from "@agentcontext/credential-management";
import { z } from "zod";
import { GitHubFailure } from "./transport";

import { githubConnection as connection, githubFineGrainedToken, githubId, type GitHubConnection } from "@agentcontext/contracts/github-setup";
export { githubId, type GitHubConnection };
const ownerLogin = z.string().regex(/^[a-z\d][a-z\d-]{0,99}$/iu);
export const account = z.object({ id: githubId, login: ownerLogin });
type AppConnection = Extract<GitHubConnection, { authentication: "github-installation" }>;
type PatConnection = Extract<GitHubConnection, { authentication: "github-fine-grained-token" }>;

export type GitHubMaterial = Extract<SecretMaterial, { authentication: GitHubConnection["authentication"] }>;
type AuthenticatedConnection =
  | { configuration: AppConnection; material: Extract<GitHubMaterial, { authentication: "github-installation" }> }
  | { configuration: PatConnection; material: Extract<GitHubMaterial, { authentication: "github-fine-grained-token" }> };

export function validateConnection(input: GitHubConnection, inputMaterial: GitHubMaterial): AuthenticatedConnection {
  const parsed = connection.safeParse(input);
  if (!parsed.success) throw new GitHubFailure("invalid-configuration");
  const configuration = parsed.data;
  const checkedMaterial = materialSchema.safeParse(inputMaterial);
  if (!checkedMaterial.success) throw new GitHubFailure("invalid-credential");
  const material = checkedMaterial.data;
  if (configuration.authentication === "github-installation" && material.authentication === "github-installation") {
    return { configuration, material: { ...material } };
  }
  if (configuration.authentication === "github-fine-grained-token" && material.authentication === "github-fine-grained-token" &&
    githubFineGrainedToken.safeParse(material.token).success) {
    return { configuration, material: { ...material } };
  }
  throw new GitHubFailure("invalid-credential");
}

export function appJwt(configuration: AppConnection, key: string, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(now) || now < 0) throw new GitHubFailure("invalid-configuration");
  try {
    if (key.length > 16384) throw new GitHubFailure("invalid-credential");
    const privateKey = createPrivateKey(key);
    if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new GitHubFailure("invalid-credential");
    }
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = encode({ iss: configuration.clientId, iat: now - 60, exp: now + 480 });
    const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + claims;
    return unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
  } catch {
    throw new GitHubFailure("invalid-credential");
  }
}