import type { AwsSetupView } from "@agentcontext/contracts";
import type { Clock } from "@agentcontext/ports";
import { onboardingProvider, type VerificationTransport, type SessionKeys } from "../src/aws-verification";

export const principal = "arn:aws:iam::123456789012:role/agentcontext/controlled-fixture";
export const workloadId = "AROACONTROLLED1234567";
export const fixedClock = { now: () => new Date("2026-01-01T00:00:00Z") };
export function verificationFixture(setup: AwsSetupView, external: string, clock: Clock = fixedClock) {
  const source: SessionKeys = { accessKeyId: "workload-fixture",secretAccessKey: "canary-access",sessionToken: "canary-session",
    expiration: new Date(clock.now().getTime()+900000) };
  const customer = { ...source, accessKeyId: "customer-fixture" };
  const inputs: Parameters<VerificationTransport["assume"]>[1][] = [];
  const regions: string[] = [];
  let session = "";
  const roleId = "AROACUSTOMER123456789", fn = "checkout";
  const caller = () => ({ account: setup.accountId,arn: `arn:aws:sts::${setup.accountId}:assumed-role/${setup.expectedRoleName}/${session}`,
    userId: roleId+":"+session });
  const transport: VerificationTransport = {
    async workload() { return source; },
    async caller(keys) { return keys === source ? { account: "123456789012",arn: "arn:aws:sts::123456789012:assumed-role/controlled-fixture/worker",
      userId: workloadId+":worker" } : caller(); },
    async assume(_keys,input) {
      inputs.push(input);
      if (input.externalId !== external) throw Object.assign(new Error("canary-raw-error"),{ name: "AccessDenied" });
      session = input.session;
      return { keys: customer,arn: caller().arn,userId: caller().userId };
    },
    async list(_keys,region) {
      regions.push(region);
      return { functions: [{ name: fn,arn: `arn:aws:lambda:${region}:${setup.accountId}:function:${fn}`,Environment: { canary: "raw-secret" } }] };
    },
    async configuration(_keys,_region,arn) { return arn; },
    async metric() { return 0; },
    async logs() { /* A successful log read projects no content. */ }
  };
  const verify = (current = async () => {},signal = new AbortController().signal) =>
    onboardingProvider(transport,clock,principal,workloadId).verify(setup,external,"attempt-1",current,signal);
  return { transport,inputs,regions,customer,source,verify };
}
