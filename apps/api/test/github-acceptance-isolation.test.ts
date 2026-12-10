import { createHash,randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it,vi } from "vitest";
import { protectedGitHubServer } from "@agentcontext/credential-worker/github-workload-channel";
import { probeGitHubBootstrapChannel } from "../src/github-acceptance-isolation";
import { githubFirewallRules,verifyGitHubEffectiveMounts,verifyGitHubFirewall,verifyGitHubMountSources } from "../../../infra/github-acceptance-host.mjs";

it("reports only observed bootstrap denials and rejects an unavailable listener",async () => {
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\github-acceptance-"+randomUUID() : join(tmpdir(),"github-acceptance-"+randomUUID()+".sock");
  const token = "1".repeat(64);
  const settings = { socketPath,token,authenticationDigest: createHash("sha256").update(token).digest("hex"),
    deploymentDigest: "2".repeat(64),scopeDigest: "3".repeat(64),organisationId: "fixture",
    agentWorkspaceId: "agents",knowledgeWorkspaceId: "knowledge" };
  const clock = { now: () => new Date("2027-01-01T00:00:00Z") };
  const dispatch = vi.fn(async () => { throw new Error("Unexpected dispatch"); });
  const server = protectedGitHubServer(settings,clock,{
    health: () => ({ stage: "bootstrap",bootNonce: "4".repeat(64) }),current: () => true,
    tools: { execute: dispatch,retrieve: dispatch,disclose: dispatch },
    sources: { inventory: dispatch,snapshot: dispatch }
  });
  server.listen(socketPath);
  await once(server,"listening");
  try {
    const result = await probeGitHubBootstrapChannel(settings,clock,60);
    expect(result).toMatchObject({ deploymentDigest: settings.deploymentDigest,scopeDigest: settings.scopeDigest,bootNonce: "4".repeat(64) });
    expect(Object.values(result.active)).toEqual(Array<string>(12).fill("denied"));
    expect(result.active).toMatchObject({ malformedReceipt:"denied",malformedSourceRevision:"denied",normalRead:"denied" });
    expect(result.active).not.toHaveProperty("wrongConnector");
    expect(result.active).not.toHaveProperty("wrongRepository");
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  }
  await expect(probeGitHubBootstrapChannel(settings,clock,60)).rejects.toThrow();
});

it("requires the host firewall to enforce exact protected forwarding and host-access rules",() => {
  const rules = githubFirewallRules(["br-authority","br-ordinary","br-protected","br-egress","br-ingress"],
    "br-egress","br-ingress",["192.0.2.40","192.0.2.60"]);
  const chains: Record<string,string[]> = {
    FORWARD:[rules.forward], "DOCKER-USER":rules.docker, INPUT:rules.host,
    M69E_GITHUB_EGRESS:rules.egress
  };
  const observed = (_program:string,...args:string[]) => chains[args.at(-1)!]!.join("\n");
  expect(()=>verifyGitHubFirewall(rules,observed)).not.toThrow();
  for (const name of Object.keys(chains)) {
    const initial = chains[name]!;
    chains[name] = [`-A ${name} -j ACCEPT`,...initial];
    expect(()=>verifyGitHubFirewall(rules,observed)).toThrow();
    chains[name] = initial;
  }
  chains.M69E_GITHUB_EGRESS = rules.egress.slice(0,-1);
  expect(()=>verifyGitHubFirewall(rules,observed)).toThrow();
  chains.M69E_GITHUB_EGRESS = rules.egress;
  chains["DOCKER-USER"] = rules.docker.filter(rule=>!rule.includes("br-ordinary"));
  expect(()=>verifyGitHubFirewall(rules,observed)).toThrow();
});

it("rejects equal, nested and aliased private mount sources while permitting the declared shared mounts",() => {
  const mount = (Source:string,Destination:string) => ({ Source,Destination,Type:"bind",RW:false });
  const ordinary = mount("/srv/ordinary","/run/github-ordinary");
  const worker = mount("/srv/protected","/run/github-worker");
  const shared = mount("/srv/scope","/run/github-scope");
  const canonical = (path:string) => path === "/srv/alias" ? "/srv/protected" : path;
  const inode = (path:string) => path === "/mnt/alias" ? "/srv/protected" : path;
  const verify = (source:string) => verifyGitHubMountSources([[{ ...ordinary,Source:source },shared],[worker,shared]],"linux-filtered",canonical,inode);
  expect(()=>verify(ordinary.Source)).not.toThrow();
  for (const overlap of ["/srv/protected","/srv/protected/private","/srv","/srv/alias","/mnt/alias/private"]) expect(()=>verify(overlap)).toThrow();
  expect(()=>verifyGitHubMountSources([[ordinary,shared],[worker,{ ...shared,Source:"/srv/other" }]],"linux-filtered",canonical,inode)).toThrow();
  const windows = mount("C:\\fixture\\data","/run/github-ordinary");
  expect(()=>verifyGitHubMountSources([[windows],[worker]],"isolated-fixture")).not.toThrow();
  expect(()=>verifyGitHubMountSources([[windows],[{ ...worker,Source:"c:\\fixture\\data\\vault" }]],"isolated-fixture")).toThrow();
});

it("rejects effective child mounts, duplicate roots and mount propagation",() => {
  const base = "68 31 0:31 /private /run/github-ordinary ro - tmpfs tmpfs ro";
  const unrelated = "69 31 0:32 /extra /run/github-ordinary-other ro - tmpfs tmpfs ro";
  const child = "70 68 0:32 /nested /run/github-ordinary/a\\040path ro - tmpfs tmpfs ro";
  const shared = base.replace(" ro -"," ro master:2 -");
  const targets = ["/run/github-ordinary"];
  expect(()=>verifyGitHubEffectiveMounts([base,unrelated].join("\n"),targets)).not.toThrow();
  for (const mounts of [[base,child],[base,base],[shared],[unrelated]]) {
    expect(()=>verifyGitHubEffectiveMounts(mounts.join("\n"),targets)).toThrow();
  }
  expect(()=>verifyGitHubEffectiveMounts(shared,targets,"isolated-fixture")).not.toThrow();
  expect(()=>verifyGitHubEffectiveMounts([shared,child].join("\n"),targets,"isolated-fixture")).toThrow();
});
