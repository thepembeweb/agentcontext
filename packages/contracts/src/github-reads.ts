import { TimestampDto, OffsetTimestampDto } from "./timestamp";
import { z } from "zod";
import { guardrailLimits } from "@agentcontext/domain";
import { githubId, githubRepositoryCheckArguments, githubRepositoryCheckResult, githubRepositoryCheckTool, githubSetupVersion } from "./github-setup";
import { SourcePreviewItem } from "./knowledge-resources";

export const githubReadLimits = {
  entries: 100, branchPages: 2, pageSize: 50, pathBytes: 512, pathDepth: 8,
  fileBytes: 48 * 1024, actionMs: 30_000, resultBytes: guardrailLimits.providerBytes,providerRequests: 96
} as const;

export const githubObjectId = z.string().regex(/^[0-9a-f]{40}$/u);
const encoder = new TextEncoder();
export const githubPathSegment = z.string().min(1).max(255)
  .regex(/^[^\\%?#:\p{Cc}/]+$/u)
  .refine(s => s !== "." && s !== ".." && !/[. ]$/u.test(s) && !/\p{Cs}/u.test(s));
export const githubPath = z.string().max(githubReadLimits.pathBytes).refine(path => {
  const segments = path.split("/");
  return path === "" || segments.length <= githubReadLimits.pathDepth &&
    encoder.encode(path).byteLength <= githubReadLimits.pathBytes && segments.every(segment => githubPathSegment.safeParse(segment).success);
});
export const githubBranchName = z.string().min(1).max(255)
  .regex(/^[A-Za-z0-9_./-]+$/u)
  .refine(ref => !ref.includes("..") && ref.split("/").every(s => s && !s.startsWith(".") && !s.endsWith(".") && !s.endsWith(".lock")));
export const githubReadRef = z.string().max(265).refine(ref => {
  const name = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : ref;
  return !name.startsWith("refs/") && !name.startsWith("-") && githubBranchName.safeParse(name).success;
});
const limit = z.number().int().min(1).max(githubReadLimits.entries).optional();
const pathArguments = githubRepositoryCheckArguments.extend({ ref: githubReadRef,path: githubPath });
const identity = z.object({ repositoryId: githubId,ownerId: githubId,fullName: z.string().min(3).max(201) }).strict();
const snapshot = identity.extend({ requestedRef: githubReadRef,commitSha: githubObjectId });
const observedAt = TimestampDto;
const metadata = identity.extend({
  name: z.string().min(1).max(100),description: z.string().max(4096).nullable(),defaultBranch: z.string().min(1).max(1024),
  visibility: z.literal("private"),archived: z.boolean(),disabled: z.literal(false),updatedAt: OffsetTimestampDto,
  observedAt,sourceUrl: z.string().url()
});
const branch = z.object({ name: z.string().min(1).max(1024),commitSha: githubObjectId,protected: z.boolean() }).strict();
const entry = z.object({
  name: githubPathSegment,path: githubPath,type: z.enum(["file","directory","symlink","submodule"]),
  size: z.number().int().nonnegative().safe().nullable(),blobSha: githubObjectId.nullable()
}).strict();
const file = snapshot.extend({
  path: githubPath,blobSha: githubObjectId,size: z.number().int().nonnegative().max(githubReadLimits.fileBytes),
  contentType: z.literal("text"),encoding: z.literal("utf-8"),trust: z.literal("untrusted-external"),
  content: z.string().max(githubReadLimits.fileBytes),truncated: z.literal(false),observedAt,sourceUrl: z.string().url()
});

export const githubReadCatalogue = {
  [githubRepositoryCheckTool.id]: { args: githubRepositoryCheckArguments,result: githubRepositoryCheckResult,permission: "contents" },
  "github.repository.get": { args: githubRepositoryCheckArguments,result: metadata,permission: "metadata" },
  "github.repository.branches.list": {
    args: githubRepositoryCheckArguments.extend({ limit }),
    result: identity.extend({ branches: z.array(branch).max(githubReadLimits.entries),complete: z.boolean() }),permission: "contents"
  },
  "github.repository.ref.resolve": {
    args: githubRepositoryCheckArguments.extend({ ref: githubReadRef }),result: snapshot,permission: "contents"
  },
  "github.repository.directory.list": {
    args: pathArguments.extend({ limit }),
    result: snapshot.extend({ path: githubPath,entries: z.array(entry).max(githubReadLimits.entries),complete: z.boolean() }),permission: "contents"
  },
  "github.repository.file.read": {
    args: pathArguments.refine(args => args.path !== ""),result: file,permission: "contents"
  }
} as const;

export type GitHubReadId = keyof typeof githubReadCatalogue;
export type GitHubReadArguments<K extends GitHubReadId> = z.output<typeof githubReadCatalogue[K]["args"]>;
export type GitHubReadResult<K extends GitHubReadId> = z.output<typeof githubReadCatalogue[K]["result"]>;
export const githubReadVersion = 1;
export const githubReadCapability = "read";
export const githubReadEffect = "read-only";

export function githubReadId(value: string): value is GitHubReadId {
  return Object.hasOwn(githubReadCatalogue,value);
}

export const githubAgentReads = ["github.repository.get","github.repository.branches.list","github.repository.directory.list","github.repository.file.read"] as const;
export type GitHubAgentReadId = typeof githubAgentReads[number];
export const githubAgentReadId = (id: string): id is GitHubAgentReadId => githubAgentReads.some(tool => tool === id);

export const githubRepositoryInvestigationSchema = { id: "schema-github-fixture-investigation", version: 1 } as const;
export const GitHubRepositoryDecision = z.object({ summary: z.string().min(1).max(2000) }).strict();
const repositoryInvestigation = GitHubRepositoryDecision.extend({
  kind: z.literal("github-repository-investigation"), executionId: githubSetupVersion.shape.id,
  repositoryId: githubId, fullName: identity.shape.fullName, commitSha: githubObjectId,
  path: githubPath, observedAt
}).strict();
export const GitHubRepositoryInvestigation = z.discriminatedUnion("synthetic",[
  repositoryInvestigation.extend({ synthetic: z.literal(true) }),
  repositoryInvestigation.extend({ synthetic: z.literal(false),modelDecision: z.literal("scripted") })
]);
export function isGitHubRepositoryInvestigation(snapshot: { graph: { id: string; version: number };
  modelConfiguration: { outputSchema?: { id: string; version: number } | null | undefined } }) {
  const { graph,modelConfiguration: { outputSchema } } = snapshot;
  return graph.id === "graph-investigator" && graph.version === 1 &&
    outputSchema?.id === githubRepositoryInvestigationSchema.id && outputSchema.version === githubRepositoryInvestigationSchema.version;
}

export type GitHubRepositoryInvestigationView = z.infer<typeof GitHubRepositoryInvestigation>;

export const githubSnapshotLimits = { files: 32,directories: 24,bytes: 1024 * 1024,providerRequests: 256 } as const;
export const githubSourceBatch = z.object({
  acquisitionId: z.string().regex(/^[a-f0-9]{64}$/u),
  items: z.array(SourcePreviewItem).max(githubSnapshotLimits.files),failures: z.array(z.string().max(1000)).max(1),
  credentialRevision: z.number().int().positive().safe(),validUntil: z.number().int().positive().safe()
}).strict();
export const githubRepositoryInventory = z.object({
  kind: z.literal("canonical-local"),providerObserved: z.literal(false),connectorId: z.string().min(1).max(128),
  originId: z.string().min(1).max(128),mode: z.enum(["managed","independent"]),
  ownerId: z.string().min(1).max(128).nullable(),createdBy: z.string().min(1).max(128),issuedAt: TimestampDto,
  credentialRevision: z.number().int().positive().safe(),validUntil: z.number().int().positive().safe(),
  repositories: z.array(githubId).max(64)
}).strict();

const disclosureDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const disclosureId = z.string().min(1).max(200);
export const githubDisclosureRequest = z.object({
  workspaceId: disclosureId, executionId: disclosureId, simulationGeneration: z.number().int().positive().safe(),
  kind: z.enum(["result","trace","checkpoint","pending","model"]), selector: disclosureDigest, dependencies: disclosureDigest
}).strict();
export const githubDisclosureDecision = z.object({
  requestDigest: disclosureDigest, validUntil: z.number().int().positive().safe()
}).strict();
