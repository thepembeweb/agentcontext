import { CreateSecretCommand, DeleteSecretCommand, DescribeSecretCommand, GetSecretValueCommand, ListSecretVersionIdsCommand,
  PutSecretValueCommand, SecretsManagerClient, UpdateSecretVersionStageCommand } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { secretManagerRegions } from "./regions";
import { awsReference, SecretFailure, validateMaterial, type FailureCode, type SecretInspector, type SecretMaterial,
  type SecretReader, type SecretReference, type SecretRetirement, type SecretWriter } from "@agentcontext/credential-management";

const config = z.object({
  region: z.enum(secretManagerRegions), account: z.string().regex(/^\d{12}$/u),
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u), mode: z.enum(["live","local-test"]),
  kmsKeyArn: z.string().optional(), timeoutMs: z.number().int().min(100).max(15000).default(5000)
}).strict();
export type Settings = z.input<typeof config>;
const knownErrors: Record<string,FailureCode> = {
  ResourceNotFoundException: "missing-secret", AccessDeniedException: "access-denied", DecryptionFailure: "kms-denied",
  EncryptionFailure: "kms-denied", InvalidParameterException: "invalid-request", InvalidRequestException: "unsupported-state",
  ResourceExistsException: "conflict", LimitExceededException: "throttled", ThrottlingException: "throttled",
  AbortError: "timeout", TimeoutError: "timeout", CredentialsProviderError: "invalid-configuration"
};
async function safe<T>(write: boolean, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof SecretFailure) throw error;
    const name = error instanceof Error ? error.name : "";
    if (error instanceof Error && name === "ResourceNotFoundException" && /version/i.test(error.message)) throw new SecretFailure("missing-version");
    if (error instanceof Error && name === "InvalidRequestException" && /scheduled for deletion/i.test(error.message)) throw new SecretFailure("scheduled-deletion");
    if (error instanceof Error && name === "AccessDeniedException" && /kms:|kms key/i.test(error.message)) throw new SecretFailure("kms-denied");
    const code = Object.hasOwn(knownErrors,name) ? knownErrors[name] : undefined;
    throw new SecretFailure(write && (!code || code === "timeout") ? "unknown-outcome" : code ?? "unavailable");
  }
}
const operations = ["CreateSecret","PutSecretValue","GetSecretValue","DescribeSecret","ListSecretVersionIds",
  "UpdateSecretVersionStage","DeleteSecret"] as const;
export type SecretDiagnostic = { operation: typeof operations[number]; outcome: "success" | "failure"; durationMs: number };
type Observer = (event: SecretDiagnostic) => void;
/** Pre-authorised live pilot transport. One captured temporary session signs all requests in this phase. */
type ExplicitSession = { accessKeyId: string; secretAccessKey: string; sessionToken: string };
export interface PilotTransport {
  session: ExplicitSession | (() => Promise<ExplicitSession>);
  reserve(operation: SecretDiagnostic["operation"]): (outcome: "success" | "denied" | "error",requestId?: string) => void;
}
function requestId(result: unknown) {
  if (typeof result !== "object" || !result || !("$metadata" in result)) return undefined;
  const metadata = result.$metadata;
  return typeof metadata === "object" && metadata && "requestId" in metadata && typeof metadata.requestId === "string" ? metadata.requestId : undefined;
}
function scoped(configured: Settings, observe?: Observer,pilot?: PilotTransport) {
  const result = config.safeParse(configured);
  if (!result.success) throw new SecretFailure("invalid-configuration");
  const c = result.data;
  const arnPrefix = "arn:aws:secretsmanager:"+c.region+":"+c.account+":secret:";
  if (c.kmsKeyArn && (!c.kmsKeyArn.startsWith("arn:aws:kms:"+c.region+":"+c.account+":key/") ||
    !/\/([a-f0-9-]{36}|mrk-[a-f0-9]{32})$/u.test(c.kmsKeyArn))) throw new SecretFailure("invalid-configuration");
  if (c.mode === "local-test" && (c.account !== "123456789012" || c.environment !== "test" || c.kmsKeyArn)) {
    throw new SecretFailure("invalid-configuration");
  }
  if (pilot && c.mode !== "live") throw new SecretFailure("invalid-configuration");
  const client = new SecretsManagerClient({ region: c.region, maxAttempts: 1,
    endpoint: c.mode === "live" ? "https://secretsmanager."+c.region+".amazonaws.com" : "http://127.0.0.1:51161",
    ...(pilot && { credentials: typeof pilot.session === "function" ? pilot.session : { ...pilot.session } }),
    ...(c.mode === "local-test" && { credentials: { accessKeyId: "testing",secretAccessKey: "testing" } }) });
  if (pilot) client.middlewareStack.add((next,context) => async args => {
    const operation = operations.find(op => op+"Command" === context.commandName);
    if (!operation) throw new SecretFailure("access-denied");
    const settle = pilot.reserve(operation);
    const response = await next(args).catch((error: unknown) => {
      const denied = error instanceof Error && error.name === "AccessDeniedException";
      settle(denied ? "denied" : "error",requestId(error)); throw error;
    });
    settle("success",requestId(response.output));
    return response;
  },{ step: "finalizeRequest",priority: "low",name: "reservePilotAttempt" });
  if (observe) client.middlewareStack.add((next,context) => async args => {
    const started = performance.now();
    const operation = operations.find(op => op+"Command" === context.commandName);
    let outcome: SecretDiagnostic["outcome"] = "failure";
    try {
      const response = await next(args);
      outcome = "success";
      return response;
    } finally {
      if (operation) {
        try { observe({ operation,outcome,durationMs: Math.max(0,performance.now()-started) }); } catch { /* Diagnostics cannot change a provider result. */ }
      }
    }
  },{ step: "initialize",name: "safeOperationCount" });
  function target(input: SecretReference) {
    const parsed = awsReference.safeParse(input);
    if (!parsed.success) throw new SecretFailure("invalid-request");
    const ref = parsed.data;
    // Encode namespace segments, preventing path injection and sensitive display names in CloudTrail.
    const org = Buffer.from(ref.organisationId).toString("hex");
    const name = ["agentcontext",c.environment,org,ref.credentialId].join("/");
    const arn = arnPrefix+name+"-";
    function verify(res: { ARN?: string | undefined; Name?: string | undefined }) {
      if (res.Name !== name || !res.ARN?.startsWith(arn) || !/^[A-Za-z0-9]{6}$/u.test(res.ARN.slice(arn.length))) {
        throw new SecretFailure("unsupported-state");
      }
    }
    return { ref,name,verify, stage: "ac-"+ref.versionId };
  }
  function options(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(c.timeoutMs);
    return { abortSignal: signal ? AbortSignal.any([signal,timeout]) : timeout };
  }
  return { c, client, target, options, close: () => client.destroy() };
}
export function secretAdministration(settings: Settings, observe?: Observer,pilot?: PilotTransport): SecretWriter & { close(): void } {
  const { c,client,target,options,close } = scoped(settings,observe,pilot);
  return { close, async store(input,value,initial,signal) {
    const { ref,name,verify,stage } = target(input);
    const fields = { ClientRequestToken: ref.versionId, SecretString: JSON.stringify(validateMaterial(value)) };
    await safe(true,async () => {
      const receipt = initial ? await client.send(new CreateSecretCommand({ Name: name,...fields,
        ...(c.kmsKeyArn && { KmsKeyId: c.kmsKeyArn }),Tags: [{ Key: "Environment",Value: c.environment },
          { Key: "Application",Value: "agentcontext" }] }),options(signal)) :
        await client.send(new PutSecretValueCommand({ SecretId: name,...fields,VersionStages: [stage] }),options(signal));
      verify(receipt);
      if (receipt.VersionId !== ref.versionId) throw new SecretFailure("unknown-outcome");
    });
  } };
}
export function secretResolution(settings: Settings, observe?: Observer,pilot?: PilotTransport): SecretReader & { close(): void } {
  const { client,target,options,close } = scoped(settings,observe,pilot);
  return { close, async readExact(input,authentication,signal) {
    const { ref,name,verify } = target(input);
    return safe(false,async () => {
      const value = await client.send(new GetSecretValueCommand({ SecretId: name, VersionId: ref.versionId }),options(signal));
      verify(value);
      if (value.VersionId !== ref.versionId || typeof value.SecretString !== "string" || value.SecretBinary ||
        Buffer.byteLength(value.SecretString) > 32768) throw new SecretFailure("unsupported-state");
      let material: SecretMaterial;
      try { material = validateMaterial(JSON.parse(value.SecretString)); }
      catch { throw new SecretFailure("unsupported-state"); }
      if (material.authentication !== authentication) throw new SecretFailure("unsupported-state");
      return material;
    });
  } };
}
export function secretInspection(settings: Settings, observe?: Observer,pilot?: PilotTransport): SecretInspector & { close(): void } {
  const { c,client,target,options,close } = scoped(settings,observe,pilot);
  return { close, async inspect(input) {
    const { ref,name,verify } = target(input);
    try {
      return await safe(false,async () => {
        const metadata = await client.send(new DescribeSecretCommand({ SecretId: name }),options());
        verify(metadata);
        if (metadata.DeletedDate) throw new SecretFailure("scheduled-deletion");
        let token: string | undefined;
        for (let page = 0; page < 4; page++) {
          const versions = await client.send(new ListSecretVersionIdsCommand({ SecretId: name, IncludeDeprecated: true,
            MaxResults: 100,...(token && { NextToken: token }) }),options());
          // Moto 5.1.11 returns the secret name in the ARN field of this operation.
          // DescribeSecret above has already verified the exact account, region, namespace and ARN.
          if (!(c.mode === "local-test" && versions.Name === name && versions.ARN === name)) verify(versions);
          if (!versions.Versions || versions.Versions.length > 100) throw new SecretFailure("unsupported-state");
          if (versions.Versions.some(v => v.VersionId === ref.versionId)) return "present";
          token = versions.NextToken;
          if (!token) return "unobserved";
        }
        throw new SecretFailure("unknown-outcome");
      });
    } catch (error) {
      if (error instanceof SecretFailure && error.code === "missing-secret") return "unobserved";
      throw error;
    }
  } };
}
/** Only the cleanup workload receives this capability. AWS deletion applies to every version of an object. */
export function secretRetirement(settings: Settings, observe?: Observer,pilot?: PilotTransport): SecretRetirement & { close(): void } {
  const { client,target,options,close } = scoped(settings,observe,pilot);
  return { close, async retire(input) {
    const { ref,name,verify,stage } = target(input);
    await safe(true,async () => {
      const metadata = await client.send(new DescribeSecretCommand({ SecretId: name }),options());
      verify(metadata);
      if (!metadata.ARN || metadata.DeletedDate) throw new SecretFailure("unsupported-state");
      const holder = Object.entries(metadata.VersionIdsToStages ?? {}).find(([,stages]) => stages.includes(stage));
      if (!holder) return;
      if (holder[0] !== ref.versionId) throw new SecretFailure("conflict");
      verify(await client.send(new UpdateSecretVersionStageCommand({ SecretId: metadata.ARN,
        VersionStage: stage,RemoveFromVersionId: ref.versionId }),options()));
    });
  }, async scheduleDeletion(input) {
    const { ref,name,verify } = target(input);
    await safe(true,async () => {
      const metadata = await client.send(new DescribeSecretCommand({ SecretId: name }),options());
      verify(metadata);
      if (!metadata.ARN || !Object.hasOwn(metadata.VersionIdsToStages ?? {},ref.versionId)) throw new SecretFailure("unsupported-state");
      if (metadata.DeletedDate) return;
      // Pin the observed ARN so that a newly-created object at the same name cannot be deleted.
      const result = await client.send(new DeleteSecretCommand({ SecretId: metadata.ARN,RecoveryWindowInDays: 7 }),options());
      verify(result);
      if (!result.DeletionDate || !Number.isFinite(result.DeletionDate.getTime())) throw new SecretFailure("unknown-outcome");
    });
  } };
}
export { pilotBootstrapKeyReader } from "./pilot-bootstrap";
