import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fenceAwsSetupAuthority, MongoCredentialLifecycle, MongoInfrastructure, PersistenceError, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { workerDatabase } from "./worker-settings";
import { AwsSetupCreate, AwsWorkspaceEnrollment, AwsWorkspaceRestriction } from "@agentcontext/contracts";
import { composeAwsSetup } from "./aws-setup";
import { composeStorage } from "./provider";
import { credentialBinding, internalId, materialSchema, SecretFailure, storageCommand } from "@agentcontext/credential-management";
import { canManageAwsSetup, credentialPermission } from "./permission";

import { credentialActor, credentialSessionProof as proof } from "./session";
const common = proof.extend({ binding: credentialBinding, workspaceId: internalId });
const op = common.extend({ operationId: internalId });
const awsRuntime = proof.extend({ organisationId: internalId,workspaceId: internalId,connectorId: internalId });
const input = z.discriminatedUnion("action",[
  common.extend({ action: z.literal("submit"),command: storageCommand,material: materialSchema }),
  common.extend({ action: z.literal("provider-status") }),common.extend({ action: z.literal("metrics") }),op.extend({ action: z.literal("inspect") }),op.extend({ action: z.literal("reconcile") }),
  op.extend({ action: z.literal("verify-synthetic") }),op.extend({ action: z.literal("activate") }),
  op.extend({ action: z.literal("revoke"),expectedRevision: z.number().int().nonnegative() }),
  op.extend({ action: z.literal("retire-orphan"),expectedRevision: z.number().int().positive() }),
  op.extend({ action: z.literal("cleanup"),expectedRevision: z.number().int().positive() }),
  awsRuntime.extend({ action: z.literal("aws-workspace-enroll"),selection: AwsWorkspaceEnrollment.omit({ workspaceId: true }) }),
  awsRuntime.extend({ action: z.literal("aws-workspace-restrict"),selection: AwsWorkspaceRestriction.omit({ workspaceId: true }) }),
  awsRuntime.extend({ action: z.literal("aws-activate-enrollment") }),
  awsRuntime.extend({ action: z.literal("aws-acceptance-enrollment") }),
  awsRuntime.extend({ action: z.literal("aws-prepare-replacement"),setup: AwsSetupCreate }),
  awsRuntime.extend({ action: z.literal("aws-retire-installation"),expectedCredentialRevision: z.number().int().positive().safe() }),
  awsRuntime.extend({ action: z.literal("aws-withdraw-installation"),expectedSetupRevision: z.number().int().positive().safe(),
    expectedCredentialRevision: z.number().int().nonnegative().safe(),operationId: internalId }),
  proof.extend({ action: z.enum(["aws-setup-inspect","aws-setup-reconcile","aws-setup-cleanup"]),
    organisationId: internalId,connectorId: internalId,expectedSetupRevision: z.number().int().positive().safe() })
]);
async function readCommand() {
  let bytes = 0;
  const parts: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const part = Buffer.from(chunk);
    if ((bytes += part.length) > 49152) throw new SecretFailure("invalid-request");
    parts.push(part);
  }
  try { return input.parse(JSON.parse(Buffer.concat(parts).toString("utf8"))); }
  catch { throw new SecretFailure("invalid-request"); }
}
async function run() {
  const c = await readCommand();
  const clock = { now: () => new Date() };
  const env = process.env;
  const local = env.CREDENTIAL_PROVIDER_MODE === "local-test";
  if (!env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u)) throw new SecretFailure("invalid-configuration");
  const runtime = await MongoInfrastructure.open(workerDatabase(env));
  try {
    await verifyFoundation(runtime.db);
    const organisationId = "organisationId" in c ? c.organisationId : c.binding.organisationId;
    const actor = await credentialActor(runtime,clock,organisationId,"workspaceId" in c ? c.workspaceId : organisationId,
      { sessionToken: c.sessionToken,csrfToken: c.csrfToken });
    if ("connectorId" in c && "workspaceId" in c) {
      const service = await composeAwsSetup(runtime,clock,{ next: () => randomUUID() },env,
        c.action === "aws-retire-installation" ? "cleanup" : c.action === "aws-prepare-replacement" ? "deployment" : "read-only",
        c.action === "aws-retire-installation" ? "cleanup" : "management");
      switch (c.action) {
        case "aws-workspace-enroll": return await service.enrollWorkspace(actor,c.connectorId,{ ...c.selection,workspaceId: c.workspaceId });
        case "aws-workspace-restrict": return await service.restrictWorkspace(actor,c.connectorId,{ ...c.selection,workspaceId: c.workspaceId });
        case "aws-activate-enrollment": return await service.activateEnrollment(actor,c.connectorId);
        case "aws-acceptance-enrollment": return await service.acceptanceEnrollmentDigest(actor,c.connectorId);
        case "aws-prepare-replacement": return await service.create(actor,c.setup,c.connectorId);
        case "aws-retire-installation": {
          const retirement = service.openRetirement();
          try { return await service.retireInstallation(actor,c.connectorId,c.expectedCredentialRevision,retirement); }
          finally { retirement.close(); }
        }
        case "aws-withdraw-installation":
          return await service.withdrawInstallation(actor,c.connectorId,c.expectedSetupRevision,c.expectedCredentialRevision,c.operationId);
      }
    }
    const key = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
    const storage = await composeStorage(runtime,env,clock,key);
    const service = new MongoCredentialLifecycle(runtime,clock,{ next: () => randomUUID() },credentialPermission(clock),key,storage.provider,storage.loadVault);
    if ("connectorId" in c) {
      const action = { "aws-setup-inspect": "inspect","aws-setup-reconcile": "reconcile","aws-setup-cleanup": "cleanup" } as const;
      const inspector = storage.inspector();
      try {
        const retirement = storage.retirement();
        try {
          return await service.recoverDisabledAwsSetup(actor,c.connectorId,c.expectedSetupRevision,action[c.action],inspector,retirement,
            tx => fenceAwsSetupAuthority(tx,actor,clock,canManageAwsSetup,true));
        } finally { retirement.close(); }
      } finally { inspector.close(); }
    }
    switch (c.action) {
      case "provider-status": await service.authorizeAdministration(actor,c.binding); return await storage.status();
      case "metrics": return await service.metrics(actor,c.binding);
      case "inspect": return await service.inspect(actor,c.binding,c.operationId);
      case "revoke": await service.revoke(actor,c.binding,c.expectedRevision,c.operationId); break;
      case "activate": await service.activate(actor,c.binding,c.operationId); break;
      case "reconcile": {
        const inspector = storage.inspector();
        try { return await service.reconcile(actor,c.binding,c.operationId,inspector); } finally { inspector.close(); }
      }
      case "submit": {
        const writer = await storage.writer(), inspector = storage.inspector();
        try { return await service.submit(actor,c.binding,c.command,c.material,writer,inspector); }
        finally { writer.close(); inspector.close(); }
      }
      case "verify-synthetic": {
        if (!local) throw new SecretFailure("access-denied");
        const reader = await storage.reader();
        try {
          await service.verify(actor,c.binding,c.operationId,reader,{ async verify(challenge,value) {
            if (value.authentication !== "github-installation" || !value.privateKey.startsWith("synthetic-")) throw new SecretFailure("unsupported-state");
            return { challenge,scope: "installation" as const,targets: [{ providerResourceId: "sample",capability: "read",region: null }] };
          } });
        } finally { reader.close(); }
        break;
      }
      case "retire-orphan":
      case "cleanup": {
        const retirement = storage.retirement();
        try {
          if (c.action === "retire-orphan") await service.retireOrphan(actor,c.binding,c.operationId,c.expectedRevision,retirement);
          else await service.cleanup(actor,c.binding,c.expectedRevision,retirement);
        } finally { retirement.close(); }
        break;
      }
    }
    return { outcome: "completed" };
  } finally { await runtime.close(); }
}
run().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error instanceof SecretFailure || error instanceof PersistenceError ? error.code : "invalid-configuration");
  process.exitCode = 1;
});
