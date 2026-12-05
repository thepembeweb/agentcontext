import { createHash } from "node:crypto";
import { z } from "zod";
import { AwsCustomerIdentity, AwsSetupParameters, AwsSetupPrincipal, AwsSetupStatus, ConnectorGrantTargetDto } from "@agentcontext/contracts";
import { fingerprint, MongoCredentialLifecycle, MongoExecutionTools, PersistenceError } from "@agentcontext/adapters-mongodb";
import { ActionIdentityDto, internalId, interruptible, matchesResubmissionProof, materialSchema,
  SecretFailure, type SecretReader } from "@agentcontext/credential-management";
import { awsLambdaId } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { AwsSessionCache } from "./aws-session-cache";
import { classifyAwsFailure, observedRole, type SessionKeys, type VerificationTransport } from "./aws-verification";

const capability = "lambda:configuration";
const tool = { id: "aws-lambda-configuration-fixture",version: 1 } as const;
const target = ConnectorGrantTargetDto.extend({ region: AwsSetupStatus.shape.stackRegion, capability: z.literal(capability) });
export const AwsCredentialAction = ActionIdentityDto.extend({ connectorId: internalId,target,
  operation: z.literal(tool.id),version: z.literal(1),deadline: z.string().datetime() });
export const AwsCredentialResult = target.pick({ providerResourceId: true,region: true }).extend({ status: z.literal("verified") });
export type AwsCredentialActionInput = z.input<typeof AwsCredentialAction>;
type Target = z.infer<typeof target>;
type Selection = Awaited<ReturnType<ReturnType<MongoExecutionTools["credentialAction"]>["current"]>>;
type ApprovedSelection = Selection & { aws: NonNullable<Selection["aws"]>; authorityPin: string };
type StsTransport = Pick<VerificationTransport,"workload" | "caller" | "assume">;

export function configurationPolicy(account: string, scope: Target) {
  const match = /^arn:aws:lambda:[a-z0-9-]+:([0-9]{12}):function:([A-Za-z0-9_-]{1,64})$/u.exec(scope.providerResourceId);
  if (!target.safeParse(scope).success || !match || match[1] !== account ||
    scope.providerResourceId !== awsLambdaId(account,scope.region,match[2]!)) throw new SecretFailure("access-denied");
  const Action = "lambda:GetFunctionConfiguration", Resource = scope.providerResourceId;
  const region = { "aws:RequestedRegion": scope.region };
  const policy = JSON.stringify({ Version: "2012-10-17",Statement: [
    { Effect: "Allow",Action,Resource,Condition: { StringEquals: region } },
    { Effect: "Deny",NotAction: [Action,"sts:GetCallerIdentity"],Resource: "*" },
    { Effect: "Deny",Action,NotResource: Resource },
    { Effect: "Deny",Action,Resource: "*",Condition: { StringNotEquals: region } }
  ] });
  if (Buffer.byteLength(policy) > 2048) throw new SecretFailure("invalid-request");
  return policy;
}

function validateKeys(keys: SessionKeys, now: number, maximum = Infinity) {
  const expiresAt = keys.expiration instanceof Date ? keys.expiration.getTime() : NaN;
  if (!materialSchema.options[2].safeParse({ authentication: "temporary-session",accessKeyId: keys.accessKeyId,
      secretAccessKey: keys.secretAccessKey,sessionToken: keys.sessionToken,expiresAt }).success ||
    !/^[A-Za-z0-9/+=]{40}$/u.test(keys.secretAccessKey) || !/^\S+$/u.test(keys.sessionToken) ||
    !(now < expiresAt && expiresAt <= maximum)) throw new SecretFailure("access-denied");
}

function safeFailure(error: unknown) {
  if (error instanceof SecretFailure) return new SecretFailure(error.code);
  if (error instanceof PersistenceError && error.code === "unknown_outcome") return new SecretFailure("unknown-outcome");
  if (error instanceof PersistenceError && error.code === "timeout") return new SecretFailure("timeout");
  return new SecretFailure("access-denied");
}
type Reader = SecretReader & { close(): void };
interface Configuration {
  deployment: string;
  namespace: string;
  workloadPrincipal: string;
  workloadRoleId: string;
  receiptKey: Uint8Array;
}
type Fixture = (keys: SessionKeys, scope: Target, signal: AbortSignal) => Promise<string>;

/** Compose inside the credential worker with the selected provider and deterministic fixture.
 * The ordinary invocation boundary receives only the worker's bounded result. */
export class AwsCredentialActionWorker {
  private readonly cache: AwsSessionCache;
  private readonly config: Configuration;
  constructor(private readonly clock: Clock,private readonly ids: IdGenerator,configuration: Configuration,
    private readonly lifecycle: MongoCredentialLifecycle,private readonly storage: { reader(): Promise<Reader> },
    private readonly transport: StsTransport,private readonly fixture: Fixture) {
    if (!configuration.deployment || !configuration.namespace || configuration.receiptKey.byteLength !== 32 ||
      !AwsSetupPrincipal.safeParse(configuration.workloadPrincipal).success ||
      !AwsCustomerIdentity.shape.roleId.safeParse(configuration.workloadRoleId).success) throw new SecretFailure("invalid-configuration");
    this.config = { ...configuration,receiptKey: Uint8Array.from(configuration.receiptKey) };
    this.cache = new AwsSessionCache(clock);
  }

  async execute(input: AwsCredentialActionInput, effects: MongoExecutionTools, cancellation?: AbortSignal) {
    const parsed = AwsCredentialAction.safeParse(input);
    if (!parsed.success) throw new SecretFailure("invalid-request");
    const action = parsed.data, scope = Object.freeze(action.target);
    const deadline = Math.min(Date.parse(action.deadline),this.clock.now().getTime()+30_000);
    const remaining = () => deadline-this.clock.now().getTime();
    if (!(remaining() > 0)) throw new SecretFailure("timeout");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new SecretFailure("timeout")),remaining());
    timer.unref();
    const signal = cancellation ? AbortSignal.any([controller.signal,cancellation]) : controller.signal;
    const budget = { signal,remainingMS: () => signal.aborted ? 0 : remaining() };
    function check(active: AbortSignal) {
      if (active.aborted) throw new SecretFailure(controller.signal.aborted ? "timeout" : "access-denied");
      if (!(remaining() > 0)) throw new SecretFailure("timeout");
    }
    let key: string | undefined;
    let unconfirmedIssue = false;
    try {
      const authority = effects.credentialAction(this.lifecycle,tool,capability,{ resourceId: scope.providerResourceId,region: scope.region },
        { connectorId: action.connectorId,resourceId: scope.providerResourceId,region: scope.region });
      const current = async (phase: "resolve" | "issue" | "continue", active: AbortSignal): Promise<ApprovedSelection> => {
        check(active);
        const row = await interruptible(authority.current(action,phase,{ signal: active,
          remainingMS: () => active.aborted ? 0 : budget.remainingMS(),
          ...(phase === "issue" && { onCommitDispatch: () => { unconfirmedIssue = true; } })
        }),active);
        if (phase === "issue") unconfirmedIssue = false;
        check(active);
        if (!row.aws || !row.authorityPin || row.credential.connectorId !== action.connectorId ||
          row.use.purpose !== "interactive" || row.use.region !== scope.region || row.use.providerResourceId !== scope.providerResourceId ||
          row.use.capability !== capability || row.aws.workloadRoleId !== this.config.workloadRoleId ||
          row.aws.workloadPrincipal !== this.config.workloadPrincipal || this.clock.now().getTime() >= row.validUntil) {
          throw new SecretFailure("access-denied");
        }
        return { ...row,aws: row.aws,authorityPin: row.authorityPin };
      };
      const initial = await current("resolve",signal), admitted = initial.authorityPin;
      const policy = configurationPolicy(initial.aws.accountId,scope);
      const issued = await current("issue",signal);
      if (issued.authorityPin !== admitted) throw new SecretFailure("access-denied");

      const authorityCheck = async (active: AbortSignal) => {
        try {
          if ((await current("continue",active)).authorityPin !== admitted) throw new SecretFailure("access-denied");
        } catch (error) {
          if (key && !active.aborted) this.cache.invalidate(key);
          throw error;
        }
      };
      const installation = fingerprint([action.organisationId,initial.aws.originId]);
      const cacheKey = fingerprint([this.config.deployment,this.config.namespace,action.organisationId,action.workspaceId,
        action.principalId,action.sessionId,action.operation,action.version,admitted,policy]);
      key = cacheKey;
      const checkCustody = async () => {
        try { await interruptible(this.readExternalId(initial,authorityCheck,signal),signal); }
        catch (error) {
          if (!signal.aborted) this.cache.invalidate(cacheKey);
          throw error;
        }
      };
      const keys = await this.cache.get(cacheKey,installation,signal,active => this.acquire(initial,scope,policy,authorityCheck,active));
      await checkCustody();
      check(signal);
      validateKeys(keys,this.clock.now().getTime());
      const arn = await interruptible(this.fixture({ ...keys,expiration: new Date(keys.expiration) },scope,signal),signal);
      if (arn !== scope.providerResourceId) throw new SecretFailure("access-denied");
      await checkCustody();
      check(signal);
      return AwsCredentialResult.parse({ providerResourceId: scope.providerResourceId,region: scope.region,status: "verified" });
    } catch (error) {
      if (unconfirmedIssue && signal.aborted) throw new SecretFailure("unknown-outcome");
      if (controller.signal.aborted || !(remaining() > 0)) throw new SecretFailure("timeout");
      throw safeFailure(error);
    } finally { clearTimeout(timer); }
  }

  private async readExternalId(current: ApprovedSelection,fence: (signal: AbortSignal) => Promise<void>,signal: AbortSignal) {
    const { aws,reference } = current;
    await fence(signal);
    signal.throwIfAborted();
    const reader = await this.storage.reader();
    let externalId: string;
    try {
      await fence(signal);
      signal.throwIfAborted();
      const material = await reader.readExact(reference,"managed-role",signal);
      if (material.authentication !== "managed-role" || !AwsSetupParameters.shape.externalId.safeParse(material.externalId).success ||
        !matchesResubmissionProof(this.config.receiptKey,reference,material,aws.proof)) throw new SecretFailure("access-denied");
      externalId = material.externalId;
    } finally { reader.close(); }
    await fence(signal);
    return externalId;
  }

  private async acquire(current: ApprovedSelection,scope: Target,policy: string,
    fence: (signal: AbortSignal) => Promise<void>,signal: AbortSignal) {
    const { aws } = current;
    const externalId = await this.readExternalId(current,fence,signal);
    signal.throwIfAborted();
    const workload = await this.transport.workload(signal);
    await fence(signal);
    validateKeys(workload,this.clock.now().getTime());
    signal.throwIfAborted();
    const identity = await this.transport.caller(workload,scope.region,signal);
    if (observedRole(identity,aws.workloadPrincipal.split(":")[4]!,aws.workloadPrincipal.split("/").at(-1)!) !== aws.workloadRoleId)
      throw new SecretFailure("access-denied");
    await fence(signal);
    validateKeys(workload,this.clock.now().getTime());
    const session = "acr-"+createHash("sha256").update(this.ids.next("aws-sts-session")).digest("hex").slice(0,32);
    let assumed: Awaited<ReturnType<StsTransport["assume"]>>;
    signal.throwIfAborted();
    try {
      assumed = await this.transport.assume(workload,{ role: aws.roleArn,externalId,policy,session },scope.region,signal);
    } catch (error) {
      const failure = classifyAwsFailure(error);
      if (failure === "throttled") throw new SecretFailure("throttled");
      if (["access_denied","region_not_enabled","region_unavailable","expired"].includes(failure)) throw new SecretFailure("access-denied");
      // STS might have issued credentials before the response was lost. There is no issuance retry.
      throw new SecretFailure("unknown-outcome");
    }
    validateKeys(assumed.keys,this.clock.now().getTime(),this.clock.now().getTime()+900_000);
    if (observedRole({ account: aws.accountId,arn: assumed.arn,userId: assumed.userId },
      aws.accountId,aws.roleName,session) !== aws.customerRoleId) throw new SecretFailure("access-denied");
    await fence(signal);
    validateKeys(assumed.keys,this.clock.now().getTime());
    signal.throwIfAborted();
    const customer = await this.transport.caller(assumed.keys,scope.region,signal);
    if (observedRole(customer,aws.accountId,aws.roleName,session) !== aws.customerRoleId ||
      customer.arn !== assumed.arn || customer.userId !== assumed.userId) throw new SecretFailure("access-denied");
    await fence(signal);
    return assumed.keys;
  }
}
