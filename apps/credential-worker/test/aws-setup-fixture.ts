import { createHash,randomBytes,randomUUID } from "node:crypto";
import { MongoAwsSetup, MongoCredentialLifecycle, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { evaluateOrganisationPermission } from "@agentcontext/application";
import { credentialPermission } from "../src/permission";
import { clock,fixtureStorage } from "./fixture";

export const awsSetupInput = {
  accountId: "000000000000",partition: "aws",accessProfile: "lambda-cloudwatch-readonly-v1",
  enabledRegions: ["us-east-1","af-south-1"],stackRegion: "eu-west-1",operationId: "initial-setup"
} satisfies Parameters<MongoAwsSetup["create"]>[1];

type Storage = Awaited<ReturnType<typeof fixtureStorage>>;
type Ports = Pick<Storage,"provider"|"writer"|"reader"|"inspector">;
export async function awsSetupService(runtime: MongoInfrastructure, adapt: (ports: Ports) => Ports = ports => ports,
  nonce = () => randomBytes(32).toString("hex"), receiptKey?: Uint8Array) {
  const key = receiptKey ?? createHash("sha256").update(`offline-setup-test/${runtime.db.databaseName}`).digest();
  const storage = await fixtureStorage(runtime);
  const ids = { next: () => randomUUID() };
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),key,storage.provider,storage.loadVault);
  const setup = new MongoAwsSetup(runtime,clock,ids,lifecycle,adapt(storage),{ receiptKey: key,randomNonce: nonce,
    trustedPrincipal: "arn:aws:iam::123456789012:role/agentcontext/controlled-fixture",
    canManage: (user,org) => evaluateOrganisationPermission(user,org,"organisation:connector:manage").allowed });
  return { setup,lifecycle,storage };
}
