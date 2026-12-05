import { awsVerificationSession, interruptible } from "@agentcontext/credential-management";
import { AwsCustomerIdentity, AwsSetupPrincipal, type AwsFinding, type AwsOnboardingEvidence, type AwsSetupView } from "@agentcontext/contracts";
import { awsLambdaId, awsRoleArn } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";

type Region = AwsSetupView["stackRegion"];
type Scope = AwsOnboardingEvidence["regions"][number];
export interface SessionKeys { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: Date }
export interface Caller { account?: string | undefined; arn?: string | undefined; userId?: string | undefined }
export interface VerificationTransport {
  workload(signal: AbortSignal): Promise<SessionKeys>;
  caller(keys: SessionKeys, region: Region, signal: AbortSignal): Promise<Caller>;
  assume(keys: SessionKeys, input: { role: string; session: string; externalId?: string; policy: string },
    region: Region, signal: AbortSignal): Promise<{ keys: SessionKeys; arn: string; userId: string }>;
  list(keys: SessionKeys, region: Region, marker: string | undefined, signal: AbortSignal):
    Promise<{ functions: { arn?: string | undefined; name?: string | undefined }[]; next?: string | undefined }>;
  configuration(keys: SessionKeys, region: Region, arn: string, signal: AbortSignal): Promise<string | undefined>;
  metric(keys: SessionKeys, region: Region, name: string, now: Date, signal: AbortSignal): Promise<number>;
  logs(keys: SessionKeys, region: Region, name: string, now: Date, signal: AbortSignal): Promise<void>;
}
export class VerificationFailure extends Error {
  constructor(readonly finding: AwsFinding) { super(finding); }
}
function reject(finding: AwsFinding): never { throw new VerificationFailure(finding); }
export function classifyAwsFailure(error: unknown): AwsFinding {
  if (error instanceof VerificationFailure) return error.finding;
  const name = error instanceof Error ? error.name : "";
  switch (name) {
    case "AccessDenied": case "AccessDeniedException": case "UnauthorizedOperation": return "access_denied";
    case "OptInRequired": case "OptInRequiredException": return "region_not_enabled";
    case "RegionDisabledException": case "RegionDisabled": return "region_unavailable";
    case "ResourceNotFoundException": return "resource_absent";
    case "Throttling": case "ThrottlingException": case "TooManyRequestsException": return "throttled";
    case "ServiceException": case "ServiceUnavailable": case "InternalFailure": case "InternalServiceError": return "temporary_failure";
    case "ExpiredToken": case "ExpiredTokenException": return "expired";
    case "TimeoutError": return "timeout";
    case "AbortError": return "cancelled";
    default: return "indeterminate";
  }
}
export function interruption(signal: AbortSignal): AwsFinding {
  return signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "cancelled";
}
const isRoleId = (id: string) => AwsCustomerIdentity.shape.roleId.safeParse(id).success;
export function observedRole(caller: Caller, account: string, name: string, session?: string) {
  if (caller.account !== account) reject("identity_mismatch");
  const match = /^arn:aws:sts::([0-9]{12}):assumed-role\/([\w+=,.@-]+)\/([\w+=,.@-]{2,64})$/u.exec(caller.arn ?? "");
  const [id, attribution, extra] = (caller.userId ?? "").split(":");
  if (!match || match[1] !== account || match[2] !== name || (session && match[3] !== session) ||
      !id || !isRoleId(id) || attribution !== match[3] || extra !== undefined) reject("role_mismatch");
  return id;
}
export interface ControlledVerificationScope {
  installationId: string;
  account: string;
  region: Region;
  customerRoleArn: string;
  customerRoleId: string;
  approvedFunctions: readonly string[];
  excludedFunction: string;
  reserve(): void;
}

function sessionPolicy(setup: AwsSetupView,scope?: ControlledVerificationScope) {
  const condition = { StringEquals: { "aws:RequestedRegion": setup.enabledRegions } };
  const statements = [
    { Effect: "Allow", Action: ["lambda:ListFunctions","cloudwatch:GetMetricStatistics"], Resource: ["*"], Condition: condition },
    { Effect: "Allow", Action: ["lambda:GetFunctionConfiguration"],
      Resource: scope ? [...scope.approvedFunctions] : setup.enabledRegions.map(r => `arn:aws:lambda:${r}:${setup.accountId}:function:*`), Condition: condition }
  ];
  if (setup.logFunctions.length) statements.push({ Effect: "Allow", Action: ["logs:FilterLogEvents"],
    Resource: setup.logFunctions.map(n => `arn:aws:logs:*:${setup.accountId}:log-group:/aws/lambda/${n}:*`), Condition: condition });
  return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

type Dispatch = <T>(keys: SessionKeys, read: boolean, request: () => Promise<T>) => Promise<T>;
async function observeRegion(transport: VerificationTransport, setup: AwsSetupView, region: Region, keys: SessionKeys,
  signal: AbortSignal, clock: Clock, dispatch: Dispatch, controlled?: ControlledVerificationScope): Promise<Scope> {
  const scope: Scope = { region, observedAt: clock.now().toISOString(), discovery: "unavailable", probes: [], resources: [], metricsWithData: [] };
  const results = new Map<Scope["probes"][number]["capability"], AwsFinding>();
  function note(capability: Scope["probes"][number]["capability"], finding: AwsFinding) {
    if (!results.has(capability) || results.get(capability) === "verified") results.set(capability,finding);
  }
  async function probe(capability: Scope["probes"][number]["capability"], request: () => Promise<void>) {
    try { await request(); note(capability,"verified"); return true; }
    catch (error) {
      if (!(error instanceof VerificationFailure)) throw error;
      note(capability,error.finding);
      return false;
    }
  }
  const seen = new Set<string>();
  let marker: string | undefined;
  try {
    for (let page = 0; page < 2; page++) {
      const list = await dispatch(keys,true,() => transport.list(keys,region,marker,signal));
      if (!Array.isArray(list.functions) || list.functions.length > 4 ||
          (list.next !== undefined && (typeof list.next !== "string" || !list.next.length || list.next.length > 2048 || list.next === marker))) reject("invalid_response");
      for (const f of list.functions) {
        if (!f.name || !/^[a-zA-Z0-9_-]{1,64}$/u.test(f.name) ||
            f.arn !== awsLambdaId(setup.accountId,region,f.name) || seen.has(f.arn)) reject("invalid_response");
        if (controlled && f.arn !== controlled.excludedFunction && !controlled.approvedFunctions.includes(f.arn))
          reject("access_denied");
        seen.add(f.arn);
        if (controlled && f.arn === controlled.excludedFunction) continue;
        scope.resources.push({ connectorId: setup.id, accountId: setup.accountId, providerResourceId: f.arn, kind: "lambda-function",
          provider: "aws", name: f.name, region, inventoryRevision: setup.accessRevision, capabilities: ["lambda:inventory"] });
      }
      marker = list.next;
      if (!marker) break;
    }
    if (controlled && (marker || !seen.has(controlled.excludedFunction) || controlled.approvedFunctions.some(arn => !seen.has(arn))))
      reject("access_denied");
    scope.discovery = marker ? "incomplete" : "complete";
    note("lambda:inventory",marker ? "incomplete" : "verified");
  } catch (error) {
    if (!(error instanceof VerificationFailure)) throw error;
    scope.resources = [];
    note("lambda:inventory",error.finding);
  }
  const deleted = new Set<string>();
  for (const resource of scope.resources) {
    const arn = resource.providerResourceId, name = resource.name;
    const configured = await probe("lambda:configuration",async () => {
      try {
        if (await dispatch(keys,true,() => transport.configuration(keys,region,arn,signal)) !== arn) reject("invalid_response");
      } catch (error) {
        if (error instanceof VerificationFailure && error.finding === "resource_absent") deleted.add(arn);
        throw error;
      }
    });
    if (!configured) continue;
    resource.capabilities.push("lambda:configuration");
    if (await probe("cloudwatch:metrics",async () => {
      const count = await dispatch(keys,true,() => transport.metric(keys,region,name,clock.now(),signal));
      if (!Number.isSafeInteger(count) || count < 0 || count > 5) reject("invalid_response");
      if (count) scope.metricsWithData.push(arn);
    })) resource.capabilities.push("cloudwatch:metrics");
    if (setup.logFunctions.includes(name) && await probe("cloudwatch:logs",() =>
      dispatch(keys,true,() => transport.logs(keys,region,name,clock.now(),signal)))) resource.capabilities.push("cloudwatch:logs");
  }
  scope.resources = scope.resources.filter(resource => !deleted.has(resource.providerResourceId));
  for (const cap of ["lambda:configuration","cloudwatch:metrics"] as const) {
    if (!results.has(cap)) note(cap,scope.discovery === "complete" && !scope.resources.length ? "resource_absent" : "indeterminate");
  }
  if (setup.logFunctions.some(name => !scope.resources.some(r => r.name === name))) note("cloudwatch:logs","resource_absent");
  scope.probes = [...results].map(([capability,finding]) => ({ capability,finding }));
  return scope;
}

export function onboardingProvider(transport: VerificationTransport, clock: Clock, principal: string, workloadRoleId: string,
  controlled?: ControlledVerificationScope) {
  if (!AwsSetupPrincipal.safeParse(principal).success || !isRoleId(workloadRoleId)) reject("workload_identity");
  return { workloadRoleId,async verify(setup: AwsSetupView, externalId: string, attemptId: string, current: () => Promise<void>, signal: AbortSignal) {
    const evidence: AwsOnboardingEvidence = { finding: "indeterminate", identity: null, regions: [] };
    const wait = async <T>(start: () => Promise<T>) => {
      if (signal.aborted) reject(interruption(signal));
      try { return await interruptible(start(),signal); }
      finally { if (signal.aborted) reject(interruption(signal)); }
    };
    const dispatch: Dispatch = async (keys,read,request) => {
      for (let attempt = 0; ; attempt++) {
        await wait(current);
        if (signal.aborted) reject(interruption(signal));
        if (!(clock.now().getTime() < keys.expiration.getTime())) reject("expired");
        try { controlled?.reserve(); return await wait(request); }
        catch (error) {
          const finding = signal.aborted ? interruption(signal) : classifyAwsFailure(error);
          if (!read || attempt || !["temporary_failure","throttled"].includes(finding)) reject(finding);
        }
      }
    };
    try {
      if (setup.mode !== "live" || setup.status !== "pending_setup" || setup.progress !== "awaiting_verification" ||
          setup.expectedRoleArn !== awsRoleArn(setup.accountId,setup.expectedRoleName) || !/^[a-f0-9]{64}$/u.test(externalId) ||
          controlled && (setup.id !== controlled.installationId || setup.accountId !== controlled.account ||
            setup.expectedRoleArn !== controlled.customerRoleArn || setup.enabledRegions.length !== 1 || setup.enabledRegions[0] !== controlled.region ||
            setup.logFunctions.some(name => !controlled.approvedFunctions.includes(awsLambdaId(setup.accountId,controlled.region,name)))))
        reject("role_mismatch");
      await wait(current);
      const source = await wait(() => transport.workload(signal).catch(() => reject("workload_identity")));
      const region = setup.enabledRegions[0] ?? reject("invalid_response");
      const caller = await dispatch(source,true,() => transport.caller(source,region,signal));
      try {
        if (observedRole(caller,principal.split(":")[4]!,principal.split("/").at(-1)!) !== workloadRoleId) reject("workload_identity");
      } catch (error) {
        if (error instanceof VerificationFailure) reject("workload_identity");
        throw error;
      }
      const session = awsVerificationSession(attemptId);
      const input = { role: setup.expectedRoleArn, session, policy: sessionPolicy(setup,controlled) };
      const issuedAt = clock.now().getTime();
      const assumed = await dispatch(source,false,() => transport.assume(source,{ ...input,externalId },region,signal));
      if (!(assumed.keys.expiration.getTime() > issuedAt && assumed.keys.expiration.getTime() <= clock.now().getTime()+900_000)) reject("expired");
      const customer = await dispatch(assumed.keys,true,() => transport.caller(assumed.keys,region,signal));
      const roleId = observedRole(customer,setup.accountId,setup.expectedRoleName,session);
      if (customer.arn !== assumed.arn || customer.userId !== assumed.userId || controlled && roleId !== controlled.customerRoleId) reject("role_mismatch");
      evidence.identity = { roleId, accountId: setup.accountId, assumedRoleArn: assumed.arn, expiresAt: assumed.keys.expiration.toISOString(),
        missingExternalIdDenied: false, incorrectExternalIdDenied: false };
      const wrong = (externalId[0] === "0" ? "1" : "0") + externalId.slice(1);
      for (const control of [undefined,wrong]) {
        try { await dispatch(source,false,() => transport.assume(source,{ ...input,...(control && { externalId: control }) },region,signal)); }
        catch (error) {
          if (!(error instanceof VerificationFailure) || error.finding !== "access_denied") throw error;
          if (control) evidence.identity.incorrectExternalIdDenied = true;
          else evidence.identity.missingExternalIdDenied = true;
          continue;
        }
        reject("external_id");
      }
      for (const selected of setup.enabledRegions) evidence.regions.push(await observeRegion(transport,setup,selected,assumed.keys,signal,clock,dispatch,controlled));
      evidence.finding = evidence.regions.flatMap(r => r.probes).find(p => p.finding !== "verified")?.finding ?? "verified";
      if (assumed.keys.expiration.getTime() <= clock.now().getTime()) reject("expired");
    } catch (error) {
      if (!(error instanceof VerificationFailure)) throw error;
      evidence.finding = error.finding;
    }
    if (!signal.aborted) {
      try { await wait(current); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    if (signal.aborted) evidence.finding = interruption(signal);
    return evidence;
  } };
}
