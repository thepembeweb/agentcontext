import { describe,expect,it } from "vitest";
import { githubPath,githubReadCatalogue,githubReadRef } from "@agentcontext/contracts/github-reads";
import { GitHubRepositoryReads } from "./reads";
import { fixtureCommit,readFixture } from "../../test/github-read-fixture";
import type { GitHubFetch } from "./transport";
import { GitHubFailure } from "./transport";
import { GitHubVerification } from "./verification";

const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const connection = { authentication: "github-fine-grained-token",userId: 50,accountId: 40 } as const;
const material = { authentication: connection.authentication,token: "github_pat_"+"a".repeat(40) };
const fallback = (fixture: ReturnType<typeof readFixture>): GitHubFetch => async url => {
  if (url.pathname === "/user") return Response.json({ id: 50,login: "person" });
  if (url.pathname === "/user/repos") return Response.json([fixture.repository]);
  return new Response(null,{ status: 404 });
};
function client(content?: string,intercept?: (url: URL,send: () => Promise<Response>) => Promise<Response>) {
  const fixture = readFixture(content),signal = new AbortController().signal;
  let checks = 0;
  const send = fixture.send(fallback(fixture));
  const observed: GitHubFetch = (url,init) => intercept ? intercept(url,() => send(url,init)) : send(url,init);
  const reads = new GitHubRepositoryReads(observed,clock,new GitHubVerification(observed,clock));
  return {
    ...fixture,count: () => checks,
    read: <K extends Exclude<keyof typeof githubReadCatalogue,"github.repository.check">>(id: K,args: import("@agentcontext/contracts/github-reads").GitHubReadArguments<K>) =>
      reads.read(id,args,connection,material,{ signal,async assertCurrent() { checks++; } },
        async () => { throw new GitHubFailure("invalid-configuration"); })
  };
}

describe("protected GitHub repository reads",() => {
  it("projects safe metadata, branches, commit, tree and text through one narrow catalogue",async () => {
    const f = client();
    const metadata = await f.read("github.repository.get",{ repositoryId: 60 });
    expect(metadata).toMatchObject({ repositoryId: 60,ownerId: 40,visibility: "private",sourceUrl: "https://github.com/team/repo60" });
    expect(metadata).not.toHaveProperty("download_url");
    expect(await f.read("github.repository.branches.list",{ repositoryId: 60,limit: 1 }))
      .toMatchObject({ branches: [{ name: "main",commitSha: fixtureCommit }],complete: false });
    expect(await f.read("github.repository.ref.resolve",{ repositoryId: 60,ref: "main" })).toMatchObject({ commitSha: fixtureCommit });
    const root = await f.read("github.repository.directory.list",{ repositoryId: 60,ref: fixtureCommit,path: "" });
    expect(root.entries.map(row => row.type)).toEqual(["file","directory","symlink","submodule"]);
    const file = await f.read("github.repository.file.read",{ repositoryId: 60,ref: fixtureCommit,path: "docs/README.md" });
    expect(file).toMatchObject({ trust: "untrusted-external",content: f.content,blobSha: f.blob,commitSha: fixtureCommit });
    expect(file.sourceUrl).toBe("https://github.com/team/repo60/blob/"+fixtureCommit+"/docs/README.md");
    expect(f.calls.filter(call => call.endsWith("/branches/main"))).toHaveLength(1);
    expect(f.count()).toBe(f.calls.length);
  });

  it.each(["/docs","docs/../private","docs//a","docs/%2e","a\\b","C:a","a?b","a#b","a\u0000b","docs/."])(
    "rejects unsafe repository path %j",path => expect(githubPath.safeParse(path).success).toBe(false));
  it.each(["refs/heads/main","main~1","main^","main..second","@{upstream}","main?x","%2e","-option"])(
    "rejects unsupported ref %j",ref => expect(githubReadRef.safeParse(ref).success).toBe(false));

  it("follows an exact annotated tag to a commit and refuses cyclic tag objects",async () => {
    const tag = "a".repeat(40),ref = "refs/tags/releases/first";
    const observed = (cyclic: boolean) => client(undefined,(url,send) => {
      if (url.pathname.endsWith("/git/ref/tags/releases/first")) {
        return Promise.resolve(Response.json({ ref,object: { type: "tag",sha: tag } }));
      }
      if (url.pathname.endsWith("/git/tags/"+tag)) {
        return Promise.resolve(Response.json({ sha: tag,object: cyclic ? { type: "tag",sha: tag } : { type: "commit",sha: fixtureCommit } }));
      }
      return send();
    });
    await expect(observed(false).read("github.repository.ref.resolve",{ repositoryId: 60,ref })).resolves.toMatchObject({ commitSha: fixtureCommit });
    await expect(observed(true).read("github.repository.ref.resolve",{ repositoryId: 60,ref })).rejects.toThrow("malformed-response");
  });

  it("denies a repeated branch page and ignores the provider's next URL",async () => {
    const f = client(undefined,async (url,send) => {
      if (!url.pathname.endsWith("/branches")) return send();
      return Response.json([{ name: "main",commit: { sha: fixtureCommit },protected: false }],
        { headers: { link: '<https://other.example.test/branches?page=2>; rel="next"' } });
    });
    await expect(f.read("github.repository.branches.list",{ repositoryId: 60 })).rejects.toThrow("malformed-response");
  });

  it("binds a rename observed before dispatch to the unchanged repository and owner",async () => {
    const f = client(undefined,(url,send) => {
      if (url.pathname === "/user/repos") return Promise.resolve(Response.json([{ ...f.repository,name: "renamed" }]));
      if (url.pathname === "/repos/team/renamed") return Promise.resolve(Response.json({ ...f.repository,name: "renamed" }));
      return send();
    });
    await expect(f.read("github.repository.get",{ repositoryId: 60 })).resolves.toMatchObject({
      repositoryId: 60,ownerId: 40,fullName: "team/renamed",sourceUrl: "https://github.com/team/renamed"
    });
  });

  it.each(["symlink","external","external/example.md"])("denies non-file or external path %s",async path => {
    const f = client();
    await expect(f.read("github.repository.file.read",{ repositoryId: 60,ref: fixtureCommit,path })).rejects.toThrow("unsupported-content");
    expect(f.calls.some(path => path.includes("/git/blobs/"))).toBe(false);
  });

  it.each(["version https://git-lfs.github.com/spec/v1\noid sha256:x\n","bin\u0000ary", "a".repeat(49_153)])(
    "blocks unsupported or oversized content",async content => {
      await expect(client(content).read("github.repository.file.read",{ repositoryId: 60,ref: fixtureCommit,path: "README.md" }))
        .rejects.toThrow(/unsupported-content|response-limit/u);
    });

  it.each([{ id: 61 },{ owner: { id: 41,login: "team" } },{ name: "renamed" },{ visibility: "public",private: false }])(
    "withholds response after repository continuity breaks: %j",async alteration => {
      let observations = 0;
      const f = client(undefined,async (url,send) => {
        const response = await send();
        return url.pathname === "/repos/team/repo60" && ++observations === 2
          ? Response.json({ ...await response.json(),...alteration }) : response;
      });
      await expect(f.read("github.repository.file.read",{ repositoryId: 60,ref: fixtureCommit,path: "README.md" }))
        .rejects.toThrow("repository-inaccessible");
    });

  it("checks returned blob contents and classifies rate limiting without requesting the next page",async () => {
    const corrupt = client(undefined,async (url,send) => {
      const response = await send();
      return url.pathname.includes("/git/blobs/") ? Response.json({ ...await response.json(),content: "!!" }) : response;
    });
    await expect(corrupt.read("github.repository.file.read",{ repositoryId: 60,ref: fixtureCommit,path: "README.md" }))
      .rejects.toThrow("malformed-response");
    const limited = client(undefined,(url,send) => url.pathname.endsWith("/branches")
      ? Promise.resolve(new Response(null,{ status: 429,headers: { "retry-after": "60" } })) : send());
    await expect(limited.read("github.repository.branches.list",{ repositoryId: 60 })).rejects.toMatchObject({
      code: "rate-limited",retryAt: clock.now().getTime()+60_000
    });
    expect(limited.calls).not.toContain("/repos/team/repo60/branches?page=2&per_page=50");
  });
});
