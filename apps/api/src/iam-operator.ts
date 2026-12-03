import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin,stdout } from "node:process";
import { resolve } from "node:path";
import { bootstrapIdentity, MongoInfrastructure, verifyFoundation, type MongoSettings } from "@agentcontext/adapters-mongodb";
import type { Clock, IdGenerator, PasswordHasher } from "@agentcontext/ports";
import { OrganisationDto, UserDto } from "@agentcontext/contracts";
import { readBootstrapIdentity } from "./bootstrap";
import { passwordPrompt } from "./password-prompt";
import { ScryptPasswordHasher } from "./security";

export async function firstOwner(runtime: MongoInfrastructure,organisationId: string,email: string,displayName: string,password: string,
  clock: Clock,ids: IdGenerator,hasher: PasswordHasher) {
  if (password.length < 12 || password.length > 128) throw new Error("Password must contain 12 to 128 characters");
  const timestamp = clock.now().toISOString();
  const organisation = OrganisationDto.parse({ id: organisationId,name: "Organisation",slug: "organisation",status: "active",
    connectorPolicy: { allowIndependentConnectors: true },publicationPolicy: { requireIndependentReview: false },createdAt: timestamp,updatedAt: timestamp });
  const user = UserDto.parse({ id: ids.next("user"),organisationId,email: email.trim().toLowerCase(),displayName,organisationRole: "organisation-owner",
    status: "active",mustChangePassword: false,createdAt: timestamp,updatedAt: timestamp,lastLoginAt: null });
  const credential = { userId: user.id,passwordHash: await hasher.hash(password),passwordChangedAt: timestamp,credentialVersion: 1 };
  return bootstrapIdentity(runtime,{ organisation,accounts: [{ user,credential }],ownershipAudit: [{ id: ids.next("audit"),organisationId,
    workspaceId: null,actorId: user.id,action: "organisation:bootstrap",resourceType: "user",resourceId: user.id,outcome: "success",
    requestId: "bootstrap",timestamp,metadata: {} }] },"bootstrap");
}

export async function importOwner(runtime: MongoInfrastructure,organisationId: string,path: string) {
  const snapshot = await readBootstrapIdentity(path);
  if (snapshot.organisation.id !== organisationId || snapshot.accounts.length !== 1) throw new Error("Expected a single-owner file for the destination organisation");
  return bootstrapIdentity(runtime,snapshot,"import");
}

async function main() {
  const [command,source] = process.argv.slice(2), org = process.env.AGENTCONTEXT_ORGANISATION_ID;
  if (!org || !["bootstrap","import-owner"].includes(command ?? "")) throw new Error("Specify bootstrap or import-owner and the organisation ID");
  const runtime = await MongoInfrastructure.open({ uri: process.env.MONGODB_URI ?? "",database: process.env.MONGODB_DATABASE ?? "",
    environment: process.env.MONGODB_ENVIRONMENT as MongoSettings["environment"] });
  try {
    await verifyFoundation(runtime.db);
    if (command === "import-owner") {
      if (!source) throw new Error("An explicit identity file path is required");
      console.log(await importOwner(runtime,org,resolve(source)));
    } else {
      if (!stdin.isTTY || !stdout.isTTY) throw new Error("Interactive terminal required");
      const reader = createInterface({ input: stdin,output: stdout });
      const email = await reader.question("Owner email: "), name = await reader.question("Owner display name: ");
      reader.close();
      const password = await passwordPrompt("Password (hidden): ");
      if (await passwordPrompt("Confirm password (hidden): ") !== password) throw new Error("Passwords do not match");
      console.log(await firstOwner(runtime,org,email,name,password,{ now: () => new Date() },{ next: p => p+"-"+randomUUID() },new ScryptPasswordHasher()));
    }
  } finally { await runtime.close(); }
}
if (process.argv[1]?.replaceAll("\\","/").endsWith("/iam-operator.ts")) {
  void main().catch(() => { console.error("IAM operator failed. Check the source, destination, schema and owner state."); process.exitCode = 1; });
}
