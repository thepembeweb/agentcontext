import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { AwsCustomerIdentity, AwsSetupParameters, AwsSetupPrincipal, AwsSetupStatus, ConnectorGrantTargetDto } from "@agentcontext/contracts";
import { currentAwsToolDisclosure, fingerprint, MongoCredentialLifecycle, MongoExecutionTools, PersistenceError, type AwsProjectionTrust, type AwsDisclosureAuthority, type SignedAwsDisclosure } from "@agentcontext/adapters-mongodb";
import { ActionIdentityDto, internalId, interruptible, matchesResubmissionProof, materialSchema,
  SecretFailure, type SecretReader } from "@agentcontext/credential-management";
import { lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { lambdaResource, type LambdaResource, type ModelJsonObject, type VersionedReference } from "@agentcontext/domain";
import { maxInventoryScope, type ToolInvocationResource } from "@agentcontext/domain/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { ProtectedReadRequest } from "@agentcontext/ports/execution";
import type { ScopedRevocationObservation } from "./aws-revocation-observation";
import { AwsSessionCache } from "./aws-session-cache";
import { AwsToolFailure, awsToolPolicy, type AwsToolOperation } from "./aws-tools-policy";
import type { AwsToolTransport } from "./aws-tools-sdk";
import { confirmDefaultLogGroup, readConfiguration, readInventory, readLogs, readMetrics } from "./aws-tool-operations";
import { classifyAwsFailure, observedRole, type SessionKeys, type VerificationTransport } from "./aws-verification";

const capability = "lambda:configuration";
const tool = { id: "aws-lambda-configuration-fixture",version: 1 } as const;
const target = ConnectorGrantTargetDto.extend({ region: AwsSetupStatus.shape.stackRegion, capability: z.literal(capability) });
const actionBase = ActionIdentityDto.extend({ connectorId: internalId,deadline: TimestampDto });
export const AwsCredentialAction = actionBase.extend({ target,operation: z.literal(tool.id),version: z.literal(1) });
const sdkIdentity = actionBase.omit({ credentialRevision: true });
export const AwsCredentialResult = target.pick({ providerResourceId: true,region: true }).extend({ status: z.literal("verified") });
export type AwsCredentialActionInput = z.input<typeof AwsCredentialAction>;
type Target = z.infer<typeof target>;
type Selection = Awaited<ReturnType<ReturnType<MongoExecutionTools["credentialAction"]>["current"]>>;
type ApprovedSelection = Selection & { aws: NonNullable<Selection["aws"]>; authorityPin: string };
type StsTransport = Pick<VerificationTransport,"workload" | "caller" | "assume">;

export function configurationPolicy(account: string, scope: Target) {
  const exact = lambdaResource(scope.providerResourceId, scope.region);
  if (!target.safeParse(scope).success || !exact || exact.accountId !== account) throw new SecretFailure("access-denied");
  return awsToolPolicy("configuration", account, exact);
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
  customerBinding?: { roleArn: string; roleId: string };
}
type Fixture = (keys: SessionKeys, scope: Target, signal: AbortSignal) => Promise<string>;
type Identity = z.infer<typeof sdkIdentity> & { credentialRevision?: number };
type Operation = {
  tool: VersionedReference; capability: string; resource: LambdaResource; args: ModelJsonObject;
  sdk?: { operation: AwsToolOperation; observedAt: string; members: ToolInvocationResource["members"] };
};
type Request = <T>(region: LambdaResource["region"], task: (keys: SessionKeys, signal: AbortSignal) => Promise<T>,
  preflight?: "configuration") => Promise<T>;
const maximumToolActions = 16;
const maximumToolRequests = 8;

function toolCounts() {
  return { authorityChecks: 0,protectedReads: 0,workloadReads: 0,stsAssume: 0,callerIdentity: 0,sdkRequests: 0,
    cache: { hit: 0,miss: 0,shared: 0 } };
}
type ToolCounts = ReturnType<typeof toolCounts>;
export type AwsToolObservation = ToolCounts & { operation: AwsToolOperation; region: LambdaResource["region"]; outcome: string; durationMs: number };

function providerFailure(error: unknown): AwsToolFailure {
  if (error instanceof AwsToolFailure) return error;
  switch (classifyAwsFailure(error)) {
    case "access_denied": return new AwsToolFailure("access-denied");
    case "resource_absent": return new AwsToolFailure("missing-resource");
    case "region_unavailable": case "region_not_enabled": return new AwsToolFailure("unsupported-region");
    case "expired": return new AwsToolFailure("expired-session");
    case "throttled": return new AwsToolFailure("throttled");
    case "timeout": return new AwsToolFailure("timeout");
    case "cancelled": return new AwsToolFailure("cancelled");
    case "invalid_response": return new AwsToolFailure("invalid-response");
    default: return new AwsToolFailure("unavailable");
  }
}

/** Compose inside the credential worker with the selected provider and deterministic fixture.
 * The ordinary invocation boundary receives only the worker's bounded result. */
export class AwsCredentialActionWorker {
  private readonly cache: AwsSessionCache;
  private readonly config: Configuration;
  private toolingInFlight = 0;
  private sdkRequestsInFlight = 0;
  constructor(private readonly clock: Clock,private readonly ids: IdGenerator,configuration: Configuration,
    private readonly lifecycle: MongoCredentialLifecycle,private readonly storage: { reader(): Promise<Reader> },
    private readonly transport: StsTransport,private readonly fixture: Fixture,private readonly sdk?: AwsToolTransport,
    private readonly observe?: (observation: AwsToolObservation) => void,
    private readonly revocation?: { functionArn: string; capture(observation: ScopedRevocationObservation): void },
    private readonly projectionTrust?: AwsProjectionTrust) {
    if (!configuration.deployment || !configuration.namespace || configuration.receiptKey.byteLength !== 32 ||
      !AwsSetupPrincipal.safeParse(configuration.workloadPrincipal).success ||
      !AwsCustomerIdentity.shape.roleId.safeParse(configuration.workloadRoleId).success) throw new SecretFailure("invalid-configuration");
    this.config = { ...structuredClone(configuration),receiptKey: Uint8Array.from(configuration.receiptKey) };
    this.cache = new AwsSessionCache(clock);
  }

  async execute(input: AwsCredentialActionInput, effects: MongoExecutionTools, cancellation?: AbortSignal) {
    const parsed = AwsCredentialAction.safeParse(input);
    if (!parsed.success) throw new SecretFailure("invalid-request");
    const action = parsed.data, scope = Object.freeze(action.target);
    const resource = lambdaResource(scope.providerResourceId, scope.region);
    if (!resource) throw new SecretFailure("invalid-request");
    return this.run(action,effects,{ tool,capability,resource,args: { resourceId: resource.resourceId,region: resource.region } },
      async dispatch => {
        const arn = await dispatch(scope.region,(keys,signal) => this.fixture(keys,scope,signal));
        if (arn !== scope.providerResourceId) throw new SecretFailure("access-denied");
        return AwsCredentialResult.parse({ providerResourceId: scope.providerResourceId,region: scope.region,status: "verified" });
      },cancellation);
  }

  currentToolDisclosure(tx: Parameters<typeof currentAwsToolDisclosure>[0], actor: Parameters<typeof currentAwsToolDisclosure>[1],
    execution: Parameters<typeof currentAwsToolDisclosure>[2],now: number,authority?: AwsDisclosureAuthority,
    controls?: Pick<SignedAwsDisclosure,"check" | "invocationLimit">) {
    if (!this.sdk || this.projectionTrust && (!controls || !authority)) throw new SecretFailure("invalid-configuration");
    const signed = this.projectionTrust && controls && authority && { ...controls,authority,trust: this.projectionTrust };
    return currentAwsToolDisclosure(tx,actor,execution,this.lifecycle,now,signed);
  }

  /** The host binds this to the same durable effects used for gateway publication. */
  toolEffects(store: ConstructorParameters<typeof MongoExecutionTools>[0], fence: ConstructorParameters<typeof MongoExecutionTools>[1],
    check: ConstructorParameters<typeof MongoExecutionTools>[2]) {
    if (!this.sdk) throw new SecretFailure("invalid-configuration");
    const effects: MongoExecutionTools = new MongoExecutionTools(store,fence,check,this.lifecycle,async (request,signal) => {
      try { return await this.executeTool(store.actor,request,effects,signal); }
      catch (failure) {
        const code = failure instanceof SecretFailure || failure instanceof AwsToolFailure ? failure.code : "invalid-response";
        if (code === "timeout") throw new ToolGatewayError("TOOL_TIMEOUT");
        if (code === "cancelled" || signal.aborted) throw new ToolGatewayError("TOOL_CANCELLED");
        if (code === "unknown-outcome") throw new ToolGatewayError("UNKNOWN_OUTCOME");
        if (code === "invalid-request") throw new ToolGatewayError("INVALID_ARGUMENTS");
        if (code === "access-denied" || code === "missing-secret" || code === "missing-version" || code === "kms-denied")
          throw new ToolGatewayError("TOOL_PERMISSION");
        if (code === "invalid-response" || code === "response-limit") throw new ToolGatewayError("INVALID_OUTPUT");
        throw new ToolGatewayError("UNKNOWN_OUTCOME");
      }
    },undefined,undefined,this.projectionTrust);
    return effects;
  }

  async executeTool(actor: Pick<Identity,"organisationId" | "workspaceId" | "principalId" | "sessionId">,
    request: ProtectedReadRequest,effects: MongoExecutionTools,cancellation?: AbortSignal) {
    if (!this.sdk) throw new SecretFailure("invalid-configuration");
    const sdk = this.sdk, operation = lambdaToolOperation(request.tool);
    if (!operation || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0) throw new AwsToolFailure("invalid-request");
    const { connectorId,receipt,observedAt } = request, ref = lambdaToolContracts[operation];
    const args = ref.input.safeParse(request.args);
    const resource = lambdaResource(request.resource.id,request.resource.region);
    const members = structuredClone(request.resource.members);
    if (!args.success || !resource || !Number.isFinite(Date.parse(observedAt)) || (operation === "inventory") !== (members !== undefined) ||
      (members?.length ?? 0) > maxInventoryScope ||
      (members?.length && (members[0]!.id !== resource.resourceId || members[0]!.region !== resource.region)) ||
      members?.some(member => !lambdaResource(member.id,member.region) ||
        lambdaResource(member.id,member.region)?.accountId !== resource.accountId ||
        ("region" in args.data && args.data.region && member.region !== args.data.region)) ||
      ("resourceId" in args.data && (args.data.resourceId !== resource.resourceId || args.data.region !== resource.region))) {
      throw new AwsToolFailure("invalid-request");
    }
    const deadline = new Date(this.clock.now().getTime()+Math.min(request.timeoutMs,30_000)).toISOString();
    const identity = sdkIdentity.parse({ ...actor,connectorId,receipt,deadline });
    if (this.toolingInFlight >= maximumToolActions) throw new AwsToolFailure("throttled");
    this.toolingInFlight++;
    try {
      const source = { target: resource, observedAt };
      return await this.run(identity,effects,{ tool: { id: ref.id,version: ref.version },capability: ref.capability,resource,args: request.args,
        sdk: { operation,observedAt,members } },async (dispatch,initial) => {
        switch (operation) {
          case "inventory": return readInventory(sdk,dispatch,source,(members ?? []).map(member => ({
            resource: lambdaResource(member.id,member.region)!,inventoryRevision: initial.inventoryRevision
          })));
          case "configuration": return readConfiguration(sdk,dispatch,source);
          case "metrics": return readMetrics(sdk,dispatch,source,lambdaToolContracts.metrics.input.parse(args.data),this.clock.now().getTime());
          case "logs": return readLogs(sdk,dispatch,source,lambdaToolContracts.logs.input.parse(args.data),async () => {
            const config = await dispatch(resource.region,(keys,signal) =>
              sdk.configuration(keys,resource.region,resource.resourceId,signal),"configuration");
            confirmDefaultLogGroup(config,resource);
          });
        }
      },cancellation);
    } finally { this.toolingInFlight--; }
  }

  private async run<T>(action: Identity,effects: MongoExecutionTools,operation: Operation,
    perform: (dispatch: Request,initial: ApprovedSelection) => Promise<T>,cancellation?: AbortSignal): Promise<T> {
    const { resource,capability,tool,sdk } = operation;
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
    const keysUsed = new Set<string>();
    const counts = sdk && this.observe ? toolCounts() : undefined;
    const observedStart = counts ? performance.now() : 0;
    let outcome = "completed";
    let unconfirmedIssue = false;
    try {
      const authority = effects.credentialAction(this.lifecycle,tool,capability,operation.args,
        { connectorId: action.connectorId,resourceId: resource.resourceId,region: resource.region,
          ...(sdk && { sdk: { observedAt: sdk.observedAt,members: sdk.members } }) });
      const current = async (phase: "resolve" | "issue" | "continue", active: AbortSignal): Promise<ApprovedSelection> => {
        check(active);
        if (counts) counts.authorityChecks++;
        const row = await interruptible(authority.current(action,phase,{ signal: active,
          remainingMS: () => active.aborted ? 0 : budget.remainingMS(),
          ...(phase === "issue" && { onCommitDispatch: () => { unconfirmedIssue = true; } })
        }),active);
        if (phase === "issue") unconfirmedIssue = false;
        check(active);
        if (!row.aws || !row.authorityPin || row.credential.connectorId !== action.connectorId ||
          (row.use.purpose !== "interactive" && (!sdk || row.use.purpose !== "background")) || row.use.region !== resource.region || row.use.providerResourceId !== resource.resourceId ||
          row.use.capability !== capability || row.aws.workloadRoleId !== this.config.workloadRoleId ||
          row.aws.workloadPrincipal !== this.config.workloadPrincipal || this.clock.now().getTime() >= row.validUntil) {
          throw new SecretFailure("access-denied");
        }
        return { ...row,aws: row.aws,authorityPin: row.authorityPin };
      };
      const initial = await current("resolve",signal), admitted = initial.authorityPin;
      const expected = this.config.customerBinding;
      if (initial.aws.accountId !== resource.accountId ||
          expected && (initial.aws.roleArn !== expected.roleArn || initial.aws.customerRoleId !== expected.roleId))
        throw new SecretFailure("access-denied");
      const issued = await current("issue",signal);
      if (issued.authorityPin !== admitted) throw new SecretFailure("access-denied");

      const authorityCheck = async (active: AbortSignal) => {
        try {
          if ((await current("continue",active)).authorityPin !== admitted) throw new SecretFailure("access-denied");
        } catch (error) {
          if (!active.aborted) for (const key of keysUsed) this.cache.invalidate(key);
          throw error;
        }
      };
      const installation = fingerprint([action.organisationId,initial.aws.originId]);
      const checkCustody = async () => {
        try { await interruptible(this.readExternalId(initial,authorityCheck,signal,counts),signal); }
        catch (error) {
          if (!signal.aborted) for (const key of keysUsed) this.cache.invalidate(key);
          throw error;
        }
      };
      let requests = 0;
      let metricSession: SessionKeys | undefined;
      let observedConfigurationSession: SessionKeys | undefined;
      const dispatch: Request = async <R>(region: LambdaResource["region"],task: (keys: SessionKeys,signal: AbortSignal) => Promise<R>,
        preflight?: "configuration"): Promise<R> => {
        check(signal);
        if (++requests > maximumToolRequests) throw new AwsToolFailure("response-limit");
        const exact = region === resource.region ? resource : sdk?.members?.map(member => lambdaResource(member.id,member.region))
          .find(member => member?.region === region);
        if (!exact) throw new SecretFailure("access-denied");
        if (preflight && sdk?.operation !== "logs") throw new SecretFailure("access-denied");
        const command = preflight ?? sdk?.operation ?? "configuration";
        const policy = awsToolPolicy(command,initial.aws.accountId,exact);
        const boundCommand = sdk ? lambdaToolContracts[command] : tool;
        if (sdk && !initial.awsCacheAuthority) throw new SecretFailure("access-denied");
        const key = fingerprint([this.config.deployment,this.config.namespace,action.organisationId,action.workspaceId,
          action.principalId,action.sessionId,boundCommand.id,boundCommand.version,initial.awsCacheAuthority ?? admitted,policy,
          ...(sdk ? [exact.resourceId,command === "inventory" ? sdk.members : null] : [])]);
        keysUsed.add(key);
        const keys = metricSession ?? await this.cache.get(key,installation,signal,
          active => this.acquire(initial,region,policy,authorityCheck,active,counts), counts && (state => { counts.cache[state]++; }));
        if (metricSession) await authorityCheck(signal);
        else {
          await checkCustody();
          // The bounded metric sequence holds one exact session. Every query rechecks durable
          // authority and expiry. Final custody must still succeed before any result is returned.
          if (sdk?.operation === "metrics") metricSession = keys;
        }
        check(signal);
        validateKeys(keys,this.clock.now().getTime());
        if (sdk && this.sdkRequestsInFlight >= maximumToolActions) throw new AwsToolFailure("throttled");
        if (sdk) this.sdkRequestsInFlight++;
        if (counts) counts.sdkRequests++;
        let pending: Promise<R>;
        try { pending = task({ ...keys,expiration: new Date(keys.expiration) },signal); }
        catch (error) { pending = Promise.reject(error); }
        if (sdk) pending = pending.finally(() => { this.sdkRequestsInFlight--; });
        try {
          const value = await interruptible(pending,signal);
          if (sdk?.operation === "configuration" && this.revocation?.functionArn === resource.resourceId)
            observedConfigurationSession = keys;
          return value;
        } catch (error) {
          if (!sdk) throw error;
          const failure = providerFailure(error);
          if (failure.code === "expired-session" || failure.code === "access-denied") this.cache.invalidate(key);
          throw failure;
        }
      };
      const result = await perform(dispatch,initial);
      await checkCustody();
      check(signal);
      if (observedConfigurationSession && this.revocation) {
        try { this.revocation.capture(this.revocationObservation(action,effects,initial,resource,observedConfigurationSession)); }
        catch { /* Observation cannot alter the governed tool result. */ }
      }
      return result;
    } catch (error) {
      const failure = unconfirmedIssue && signal.aborted ? new SecretFailure("unknown-outcome") :
        controller.signal.aborted || !(remaining() > 0) ? new SecretFailure("timeout") :
        sdk && cancellation?.aborted ? new AwsToolFailure("cancelled") :
        sdk && error instanceof AwsToolFailure ? error :
        sdk && error instanceof z.ZodError ? new AwsToolFailure("invalid-response") : safeFailure(error);
      outcome = failure.code;
      throw failure;
    } finally {
      clearTimeout(timer);
      if (sdk && counts) {
        try { this.observe?.({ ...counts,operation: sdk.operation,region: resource.region,outcome,durationMs: Math.max(0,performance.now()-observedStart) }); }
        catch { /* Diagnostic delivery does not control the protected action. */ }
      }
    }
  }

  private revocationObservation(actor: Identity,effects: MongoExecutionTools,initial: ApprovedSelection,
    resource: LambdaResource,keys: SessionKeys): ScopedRevocationObservation {
    const expected = this.sdk!, { region,resourceId } = resource;
    const baselineAttemptId = actor.receipt.attemptId;
    const sessionDigest = createHmac("sha256",this.config.receiptKey).update(JSON.stringify([
      "agentcontext-aws-revocation-session-v1",this.config.deployment,actor.receipt,resourceId,initial.authorityPin,
      keys.accessKeyId,keys.sessionToken,keys.expiration.getTime()
    ])).digest("hex");
    const current = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const deadline = this.clock.now().getTime() + 5_000;
      await effects.verifyAwsObservation(actor.receipt,initial.authorityPin,{
        signal,remainingMS: () => signal.aborted ? 0 : Math.max(0,deadline-this.clock.now().getTime())
      });
      signal.throwIfAborted();
    };
    const classify = (error: unknown) => {
      if (error instanceof PersistenceError) return "local-denied";
      const code = providerFailure(error).code;
      return code === "access-denied" || code === "expired-session" ? code : "inconclusive";
    };
    return {
      expiresAt: keys.expiration.getTime(),expectedFunction: resourceId,baselineAttemptId,sessionDigest,
      warm: async signal => {
        try { await this.readExternalId(initial,current,signal); }
        catch { return "local-denied"; }
        if (this.sdkRequestsInFlight >= maximumToolActions) return "inconclusive";
        this.sdkRequestsInFlight++;
        const physical = Promise.resolve().then(() => expected.configuration(keys,region,resourceId,signal))
          .finally(() => { this.sdkRequestsInFlight--; });
        try {
          const observed = await interruptible(physical,signal);
          return observed.FunctionArn === resourceId ? "accepted" : "inconclusive";
        } catch (error) { return classify(error); }
      },
      cold: async signal => {
        try { await current(signal); }
        catch { return "local-denied"; }
        // Keep provider denials distinct from custody, expiry and ambiguous issuance.
        const observeAssume = async () => {
          const externalId = await this.readExternalId(initial,current,signal);
          const workload = await this.transport.workload(signal);
          await current(signal);
          validateKeys(workload,this.clock.now().getTime());
          const observed = await this.transport.caller(workload,region,signal);
          const { aws } = initial;
          if (observedRole(observed,aws.workloadPrincipal.split(":")[4]!,aws.workloadPrincipal.split("/").at(-1)!) !== aws.workloadRoleId)
            return "local-denied" as const;
          await current(signal);
          const session = "acr-"+createHash("sha256").update(this.ids.next("aws-revocation-session")).digest("hex").slice(0,32);
          try {
            const issued = await this.transport.assume(workload,{ role: aws.roleArn,externalId,session,
              policy: awsToolPolicy("configuration",aws.accountId,resource) },region,signal);
            validateKeys(issued.keys,this.clock.now().getTime(),this.clock.now().getTime()+900_000);
            return observedRole({ account: aws.accountId,arn: issued.arn,userId: issued.userId },aws.accountId,aws.roleName,session) === aws.customerRoleId ?
              "accepted" as const : "inconclusive" as const;
          } catch (error) { return classify(error); }
        };
        try {
          const physical = this.cache.withPhysicalAcquisition(observeAssume);
          return await interruptible(physical,signal);
        } catch (error) {
          return signal.aborted || error instanceof SecretFailure && error.code === "throttled" ? "inconclusive" : "local-denied";
        }
      }
    };
  }

  private async readExternalId(current: ApprovedSelection,fence: (signal: AbortSignal) => Promise<void>,signal: AbortSignal,counts?: ToolCounts) {
    const { aws,reference } = current;
    await fence(signal);
    signal.throwIfAborted();
    const reader = await this.storage.reader();
    let externalId: string;
    try {
      await fence(signal);
      signal.throwIfAborted();
      if (counts) counts.protectedReads++;
      const material = await reader.readExact(reference,"managed-role",signal);
      if (material.authentication !== "managed-role" || !AwsSetupParameters.shape.externalId.safeParse(material.externalId).success ||
        !matchesResubmissionProof(this.config.receiptKey,reference,material,aws.proof)) throw new SecretFailure("access-denied");
      externalId = material.externalId;
    } finally { reader.close(); }
    await fence(signal);
    return externalId;
  }

  private async acquire(current: ApprovedSelection,region: LambdaResource["region"],policy: string,
    fence: (signal: AbortSignal) => Promise<void>,signal: AbortSignal,counts?: ToolCounts) {
    const { aws } = current;
    const externalId = await this.readExternalId(current,fence,signal,counts);
    signal.throwIfAborted();
    if (counts) counts.workloadReads++;
    const workload = await this.transport.workload(signal);
    await fence(signal);
    validateKeys(workload,this.clock.now().getTime());
    signal.throwIfAborted();
    if (counts) counts.callerIdentity++;
    const identity = await this.transport.caller(workload,region,signal);
    if (observedRole(identity,aws.workloadPrincipal.split(":")[4]!,aws.workloadPrincipal.split("/").at(-1)!) !== aws.workloadRoleId)
      throw new SecretFailure("access-denied");
    await fence(signal);
    validateKeys(workload,this.clock.now().getTime());
    const session = "acr-"+createHash("sha256").update(this.ids.next("aws-sts-session")).digest("hex").slice(0,32);
    let assumed: Awaited<ReturnType<StsTransport["assume"]>>;
    signal.throwIfAborted();
    try {
      if (counts) counts.stsAssume++;
      assumed = await this.transport.assume(workload,{ role: aws.roleArn,externalId,policy,session },region,signal);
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
    if (counts) counts.callerIdentity++;
    const customer = await this.transport.caller(assumed.keys,region,signal);
    if (observedRole(customer,aws.accountId,aws.roleName,session) !== aws.customerRoleId ||
      customer.arn !== assumed.arn || customer.userId !== assumed.userId) throw new SecretFailure("access-denied");
    await fence(signal);
    return assumed.keys;
  }
}
