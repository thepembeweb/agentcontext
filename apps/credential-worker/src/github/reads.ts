import { createHash } from "node:crypto";
import { z } from "zod";
import {
  githubBranchName,githubObjectId,githubPath,githubPathSegment,githubReadCatalogue,githubReadLimits,
  type GitHubReadArguments,type GitHubReadId,type GitHubReadResult
} from "@agentcontext/contracts/github-reads";
import type { Clock } from "@agentcontext/ports";
import type { GitHubConnection,GitHubMaterial } from "./authentication";
import type { IssueInstallationToken } from "./token-cache";
import { GitHubFailure,GitHubTransport,type GitHubFetch,type VerificationAuthority } from "./transport";
import { repository,type GitHubVerification,type InstallationSession } from "./verification";

const pointer = z.object({ sha: githubObjectId });
const providerBranch = z.object({ name: z.string().min(1).max(1024).regex(/^[^\p{Cc}]+$/u),commit: pointer,protected: z.boolean() });
const branchPage = z.array(providerBranch).max(githubReadLimits.pageSize);
const providerCommit = pointer.extend({ tree: pointer });
const tagTarget = pointer.extend({ type: z.enum(["commit","tag","tree","blob"]) });
const tagReference = z.object({ ref: z.string().max(265),object: tagTarget });
const tagObject = pointer.extend({ object: tagTarget });
const treeEntry = z.object({
  path: z.string().min(1).max(1024),sha: githubObjectId,
  mode: z.enum(["100644","100755","040000","120000","160000"]),
  type: z.enum(["blob","tree","commit"]),size: z.number().int().nonnegative().safe().optional()
}).refine(entry => entry.type === (entry.mode === "040000" ? "tree" : entry.mode === "160000" ? "commit" : "blob"));
const providerTree = pointer.extend({ truncated: z.boolean(),tree: z.array(treeEntry).max(10_000) });
const maximumBase64 = Math.ceil(githubReadLimits.fileBytes / 3) * 4;
const providerBlob = pointer.extend({
  size: z.number().int().nonnegative().safe(),encoding: z.literal("base64"),content: z.string().max(maximumBase64 + 4096)
});
type Read = Exclude<GitHubReadId,"github.repository.check">;
type Result = GitHubReadResult<Read>;
type Request = Parameters<GitHubTransport["request"]>[1];
type ReadContext = {
  authority: VerificationAuthority;
  expected: z.output<typeof repository>;
  request: Omit<Request,"path">;
  path: string;
  url: string;
  identity: { repositoryId: number; ownerId: number; fullName: string };
};
const portablePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export class GitHubRepositoryReads {
  private readonly transport: GitHubTransport;

  constructor(send: GitHubFetch,private readonly clock: Clock,private readonly verifier: GitHubVerification,
    reservePhysicalRequest?: () => void) {
    this.transport = new GitHubTransport(send,clock,reservePhysicalRequest);
  }

  async read<K extends Read>(id: K,args: GitHubReadArguments<K>,connection: GitHubConnection,material: GitHubMaterial,
    authority: VerificationAuthority,acquire: (issue: IssueInstallationToken) => Promise<InstallationSession>): Promise<GitHubReadResult<K>>;
  async read(id: Read,args: GitHubReadArguments<Read>,connection: GitHubConnection,material: GitHubMaterial,
    authority: VerificationAuthority,acquire: (issue: IssueInstallationToken) => Promise<InstallationSession>): Promise<Result> {
    const operation = githubReadCatalogue[id];
    const input = operation.args.safeParse(args);
    if (!input.success) throw new GitHubFailure("invalid-configuration");
    const session = await this.verifier.repositorySession(connection,material,input.data.repositoryId,authority,acquire,
      operation.permission === "contents");
    const expected = session.repository;
    if (expected.visibility !== "private" || expected.disabled === true) throw new GitHubFailure("repository-inaccessible");
    const names = encodeURIComponent(expected.owner) + "/" + encodeURIComponent(expected.name);
    const context: ReadContext = {
      authority,expected,path: "/repos/" + names,url: "https://github.com/" + names,
      request: { token: session.session.token,missing: "repository-inaccessible",
        ...(session.session.kind === "installation" && { credentialDeadline: session.session.validUntil }) },
      identity: { repositoryId: expected.id,ownerId: expected.ownerId,fullName: expected.fullName }
    };
    const before = await this.observe(context);
    const result = await this.operation(id,input.data,context,before);
    await this.observe(context);
    if ("observe" in session) {
      const current = await session.observe();
      this.sameRepository(expected,current);
    }
    const validated = operation.result.safeParse(result);
    if (!validated.success) throw new GitHubFailure("malformed-response");
    const rendered = JSON.stringify(validated.data);
    if (Buffer.byteLength(rendered) > githubReadLimits.resultBytes) throw new GitHubFailure("response-limit");
    const secret = material.authentication === "github-fine-grained-token" ? material.token : material.privateKey;
    const contains = (value: string) => rendered.includes(JSON.stringify(value).slice(1,-1));
    if (contains(context.request.token) || contains(secret) || /github_pat_[a-z\d_]{30,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/iu.test(rendered)) {
      throw new GitHubFailure("unsupported-content");
    }
    return validated.data;
  }

  private get<T>(context: ReadContext,path: string,schema: z.ZodType<T,z.ZodTypeDef,unknown>,
    options?: Partial<Pick<Request,"query" | "missing" | "responseBytes">>) {
    return this.transport.request(schema,{ ...context.request,...options,path: context.path + path },context.authority);
  }

  private sameRepository(expected: ReadContext["expected"],observed: ReadContext["expected"]) {
    if (observed.id !== expected.id || observed.ownerId !== expected.ownerId || observed.fullName !== expected.fullName ||
      observed.visibility !== "private" || observed.disabled === true) throw new GitHubFailure("repository-inaccessible");
  }

  private async observe(context: ReadContext) {
    const { data } = await this.get(context,"",repository);
    this.sameRepository(context.expected,data);
    if (data.disabled !== false || data.private !== true) throw new GitHubFailure("malformed-response");
    return data;
  }

  private async operation(id: Read,args: GitHubReadArguments<Read>,context: ReadContext,before: ReadContext["expected"]): Promise<Result> {
    const { identity,url } = context;
    const observedAt = this.clock.now().toISOString();
    if (id === "github.repository.get") {
      if (before.description === undefined || before.updatedAt === undefined) throw new GitHubFailure("malformed-response");
      return { ...identity,name: before.name,description: before.description,defaultBranch: before.defaultBranch,
        visibility: "private",archived: before.archived,disabled: false,updatedAt: before.updatedAt,observedAt,sourceUrl: url };
    }
    if (id === "github.repository.branches.list") {
      const limit = "limit" in args ? args.limit ?? githubReadLimits.entries : githubReadLimits.entries;
      return this.branches(context,limit);
    }
    if (!("ref" in args)) throw new GitHubFailure("invalid-configuration");
    const commit = await this.resolve(context,args.ref);
    const snapshot = { ...identity,requestedRef: args.ref,commitSha: commit.sha };
    if (id === "github.repository.ref.resolve") return snapshot;
    if (!("path" in args)) throw new GitHubFailure("invalid-configuration");
    const path = args.path;
    if (id === "github.repository.directory.list") {
      const limit = "limit" in args ? args.limit ?? githubReadLimits.entries : githubReadLimits.entries;
      const target = path ? await this.find(context,commit.tree.sha,path.split("/")) : null;
      if (target && target.type !== "tree") throw new GitHubFailure("unsupported-content");
      const tree = await this.tree(context,target?.sha ?? commit.tree.sha);
      const entries = tree.tree.flatMap(entry => {
        const fullPath = path ? path + "/" + entry.path : entry.path;
        if (!githubPathSegment.safeParse(entry.path).success || !githubPath.safeParse(fullPath).success) return [];
        const type = entry.mode === "040000" ? "directory" : entry.mode === "160000" ? "submodule" :
          entry.mode === "120000" ? "symlink" : "file";
        return [{ name: entry.path,path: fullPath,type,size: entry.size ?? null,blobSha: entry.type === "blob" ? entry.sha : null } as const];
      });
      return { ...snapshot,path,entries: entries.slice(0,limit),complete: !tree.truncated && tree.tree.length === entries.length && entries.length <= limit };
    }
    const target = await this.find(context,commit.tree.sha,path.split("/"));
    const content = await this.text(context,target);
    return { ...snapshot,path,blobSha: target.sha,size: Buffer.byteLength(content),contentType: "text",encoding: "utf-8",
      trust: "untrusted-external",content,truncated: false,observedAt,sourceUrl: url + "/blob/" + commit.sha + "/" + portablePath(path) };
  }

  private async branches(context: ReadContext,limit: number) {
    const branches: z.output<typeof providerBranch>[] = [];
    const names = new Set<string>();
    let complete = false;
    for (let page = 1; page <= githubReadLimits.branchPages && branches.length < limit; page++) {
      const { data,hasNext } = await this.get(context,"/branches",branchPage,
        { query: { page: String(page),per_page: String(githubReadLimits.pageSize) } });
      if (!data.length && hasNext) throw new GitHubFailure("malformed-response");
      for (const branch of data) {
        if (names.has(branch.name)) throw new GitHubFailure("malformed-response");
        names.add(branch.name);
        branches.push(branch);
      }
      complete = !hasNext && branches.length <= limit;
      if (!hasNext) break;
    }
    return { ...context.identity,branches: branches.slice(0,limit).map(({ name,commit,protected: protectedBranch }) =>
      ({ name,commitSha: commit.sha,protected: protectedBranch })),complete };
  }

  private async resolve(context: ReadContext,ref: string) {
    const sha = githubObjectId.safeParse(ref);
    let commitSha = ref;
    if (ref.startsWith("refs/tags/")) {
      commitSha = await this.tagCommit(context,ref);
    } else if (!sha.success) {
      const { data } = await this.get(context,"/branches/" + encodeURIComponent(githubBranchName.parse(ref)),providerBranch,
        { missing: "ref-unavailable" });
      if (data.name !== ref) throw new GitHubFailure("malformed-response");
      commitSha = data.commit.sha;
    }
    const { data } = await this.get(context,"/git/commits/" + commitSha,providerCommit,{ missing: "ref-unavailable" });
    if (data.sha !== commitSha) throw new GitHubFailure("malformed-response");
    return data;
  }

  private async tagCommit(context: ReadContext,ref: string) {
    const { data } = await this.get(context,"/git/ref/" + portablePath(ref.slice("refs/".length)),tagReference,{ missing: "ref-unavailable" });
    if (data.ref !== ref) throw new GitHubFailure("malformed-response");
    let target = data.object;
    const visited = new Set<string>();
    while (target.type === "tag" && visited.size < 4) {
      if (visited.has(target.sha)) throw new GitHubFailure("malformed-response");
      visited.add(target.sha);
      const { data } = await this.get(context,"/git/tags/" + target.sha,tagObject,{ missing: "ref-unavailable" });
      if (data.sha !== target.sha) throw new GitHubFailure("malformed-response");
      target = data.object;
    }
    if (target.type !== "commit") throw new GitHubFailure("unsupported-content");
    return target.sha;
  }

  private async tree(context: ReadContext,sha: string) {
    const { data } = await this.get(context,"/git/trees/" + sha,providerTree,{ missing: "path-unavailable" });
    if (data.sha !== sha || new Set(data.tree.map(entry => entry.path)).size !== data.tree.length) {
      throw new GitHubFailure("malformed-response");
    }
    return data;
  }

  private async find(context: ReadContext,root: string,path: string[]) {
    let sha = root;
    for (const [index,segment] of path.entries()) {
      const tree = await this.tree(context,sha);
      if (tree.truncated) throw new GitHubFailure("response-limit");
      const entry = tree.tree.find(entry => entry.path === segment);
      if (!entry) throw new GitHubFailure("path-unavailable");
      if (index === path.length - 1) return entry;
      if (entry.type !== "tree") throw new GitHubFailure("unsupported-content");
      sha = entry.sha;
    }
    throw new GitHubFailure("invalid-configuration");
  }

  private async text(context: ReadContext,target: z.output<typeof treeEntry>) {
    if ((target.mode !== "100644" && target.mode !== "100755") || target.size === undefined) throw new GitHubFailure("unsupported-content");
    if (target.size > githubReadLimits.fileBytes) throw new GitHubFailure("response-limit");
    const { data } = await this.get(context,"/git/blobs/" + target.sha,providerBlob,
      { missing: "path-unavailable",responseBytes: 224 * 1024 });
    if (data.sha !== target.sha || data.size !== target.size) throw new GitHubFailure("malformed-response");
    const base64 = data.content.replace(/\r?\n/gu,"");
    if (base64.length > maximumBase64 || base64.length !== 4 * Math.ceil(data.size / 3) ||
      !/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) throw new GitHubFailure("malformed-response");
    const bytes = Buffer.from(base64,"base64");
    if (bytes.length !== data.size || bytes.toString("base64") !== base64 ||
      createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex") !== data.sha) {
      throw new GitHubFailure("malformed-response");
    }
    let text: string;
    try { text = new TextDecoder("utf-8",{ fatal: true,ignoreBOM: true }).decode(bytes); }
    catch { throw new GitHubFailure("unsupported-content"); }
    if (/(?![\t\r\n])\p{Cc}/u.test(text) ||
      /^\uFEFF?version https:\/\/git-lfs\.github\.com\/spec\/v1(?:\r?\n|$)/u.test(text)) {
      throw new GitHubFailure("unsupported-content");
    }
    return text;
  }
}
