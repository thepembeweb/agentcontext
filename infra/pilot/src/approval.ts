import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { parsePilotConfig, pilotName, type PilotConfig } from "./config";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const gitSha = z.string().regex(/^[a-f0-9]{40}$/u);
const recordSchema = z.object({
  kind: z.literal("agentcontext-pilot-deployment-v1"),
  candidate: gitSha,
  configSha256: sha256,
  proposalSha256: sha256
}).strict();
const proposalIdentitySchema = z.object({ candidate: gitSha, configSha256: sha256, stackName: z.string() }).strict();
const lockedTemplateSchema = z.object({
  Parameters: z.object({
    DeploymentApproval: z.object({ Type: z.literal("String"), Default: z.literal("review-only"),
      AllowedValues: z.tuple([z.literal("review-only")]) }).passthrough()
  }).passthrough(),
  Rules: z.object({
    RequireOwnerApproval: z.object({
      Assertions: z.tuple([z.object({
        Assert: z.object({ "Fn::Equals": z.tuple([z.object({ Ref: z.literal("DeploymentApproval") }).strict(),
          z.literal("owner-approved")]) }).strict(),
        AssertDescription: z.string()
      }).strict()])
    }).strict()
  }).passthrough(),
  Resources: z.record(z.string(), z.unknown()).refine(resources => Object.keys(resources).length > 0),
  Outputs: z.record(z.string(), z.unknown())
}).passthrough();

const proposalSchema = lockedTemplateSchema.extend({
  Metadata: z.object({ PilotProposal: proposalIdentitySchema }).passthrough()
});
const reviewTemplateSchema = lockedTemplateSchema.extend({
  Metadata: z.object({ PilotProposal: proposalIdentitySchema.optional() }).passthrough().optional()
});

export function parseLockedProposal(raw: unknown) {
  const result = reviewTemplateSchema.safeParse(raw);
  if (!result.success) throw new Error("Expected an intact, locked deployment proposal");
  return result.data;
}

// JSON object field order is immaterial. Array order remains part of the identity.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const fields = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return "{" + fields.map(([key, entry]) => JSON.stringify(key) + ":" + canonicalJson(entry)).join(",") + "}";
  }
  throw new Error("Expected a JSON value for the deployment identity");
}

export function jsonSha256(value: unknown) {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function currentCandidate() {
  const git = (...args: string[]) => execFileSync("git", args, {
    encoding: "utf8", env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" }
  }).trim();
  if (git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("Use a clean implementation checkout for deployment evidence");
  }
  return gitSha.parse(git("rev-parse", "--verify", "HEAD"));
}

export function proposalIdentity(config: PilotConfig, candidate: string) {
  return { candidate: gitSha.parse(candidate), configSha256: jsonSha256(config), stackName: pilotName(config) };
}

function validateProposal(rawConfig: unknown, rawTemplate: unknown, candidate: string, now: Date) {
  const config = parsePilotConfig(rawConfig, now);
  if (config.approval.mode !== "approved") throw new Error("Review-only configuration cannot be authorized");
  const reviewed = proposalSchema.safeParse(rawTemplate);
  if (!reviewed.success) throw new Error("Expected an intact, locked deployment proposal");
  const template = reviewed.data;
  const identity = proposalIdentity(config, candidate);
  if (canonicalJson(template.Metadata.PilotProposal) !== canonicalJson(identity)) {
    throw new Error("Deployment proposal does not match the configuration and implementation candidate");
  }
  const record = recordSchema.parse({
    kind: "agentcontext-pilot-deployment-v1",
    candidate: identity.candidate,
    configSha256: identity.configSha256,
    proposalSha256: jsonSha256(template)
  });
  return { config: { ...config, approval: config.approval }, template, record };
}

export function approvalRecord(rawConfig: unknown, proposal: unknown, candidate: string, now: Date) {
  return validateProposal(rawConfig, proposal, candidate, now).record;
}

export function authorizeDeployment(input: {
  rawConfig: unknown;
  proposal: unknown;
  candidate: string;
  record: unknown;
  signature: Uint8Array;
  trustedPublicKey: string;
  now: Date;
}) {
  const { config, template, record } = validateProposal(input.rawConfig, input.proposal, input.candidate, input.now);
  const submitted = recordSchema.safeParse(input.record);
  if (!submitted.success || canonicalJson(submitted.data) !== canonicalJson(record)) {
    throw new Error("Owner approval record does not match the exact deployment proposal");
  }
  if (!input.trustedPublicKey.startsWith("-----BEGIN PUBLIC KEY-----")) {
    throw new Error("Expected the independently supplied owner public key");
  }
  const key = createPublicKey(input.trustedPublicKey);
  if (key.asymmetricKeyType !== "ed25519" || input.signature.length !== 64 ||
      !verify(null, Buffer.from(canonicalJson(record), "utf8"), key, input.signature)) {
    throw new Error("Owner approval signature verification failed");
  }
  // The permitted parameter is a receipt for this exact proposal. IAM remains the execution boundary.
  const parameterValue = "approved-" + jsonSha256(record);
  return {
    config,
    stackName: template.Metadata.PilotProposal.stackName,
    parameterValue,
    template: {
      ...template,
      Parameters: {
        ...template.Parameters,
        DeploymentApproval: {
          ...template.Parameters.DeploymentApproval,
          AllowedValues: ["review-only", parameterValue]
        }
      },
      Rules: {
        ...template.Rules,
        RequireOwnerApproval: {
          Assertions: [{
            Assert: { "Fn::Equals": [{ Ref: "DeploymentApproval" }, parameterValue] },
            AssertDescription: "Deployment requires the receipt for this owner-signed proposal."
          }]
        }
      }
    }
  };
}
