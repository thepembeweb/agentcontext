import { execFileSync } from "node:child_process";
import { createPrivateKey,sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { realpathSync,statSync } from "node:fs";
import { isIPv4 } from "node:net";
import { posix,win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "../apps/api/node_modules/zod/index.js";
import { canonicalJson } from "../packages/domain/src/model-gateway";
import { githubActivationEvidence } from "../apps/credential-worker/src/github/acceptance-activation";
import { githubDeploymentConfigurationHash as hash,githubObservedHost,type GitHubObservedHost } from "../apps/credential-worker/src/github/acceptance-deployment";
import { gitHubCandidateLabel } from "./github-acceptance-images.mjs";

const id = z.string().regex(/^[a-f0-9]{64}$/u);
const names = z.object({ edge:id,ordinary:id,protectedWorker:id,mongo:id }).strict();
const network = z.object({
  Id:id,Name:z.string().min(1),Internal:z.boolean(),EnableIPv6:z.literal(false),Driver:z.literal("bridge"),
  Options:z.record(z.string(),z.string()).nullable(),Containers:z.record(z.string(),z.unknown()).nullable()
});
const inspectedContainer = z.object({
  Id:id,Image:z.string(),Config:z.object({ User:z.string(),Entrypoint:z.array(z.string()).nullable() }),
  State:z.object({ Running:z.boolean(),Pid:z.number().int().nonnegative().optional() }),
  HostConfig:z.object({ ReadonlyRootfs:z.boolean(),Privileged:z.boolean(),NetworkMode:z.string(),PidMode:z.string(),
    CapAdd:z.array(z.string()).nullable(),CapDrop:z.array(z.string()).nullable(),SecurityOpt:z.array(z.string()).nullable(),
    PortBindings:z.record(z.string(),z.unknown()).nullable() }),
  Mounts:z.array(z.object({ Type:z.string(),Source:z.string(),Destination:z.string(),RW:z.boolean(),Propagation:z.string().optional() })),
  NetworkSettings:z.object({ Networks:z.record(z.string(),z.object({ NetworkID:id })) })
});
const inspectedImage = z.object({
  Id: z.string(),Config: z.object({ Labels: z.record(z.string(),z.string()).nullable() })
});
const policy = z.object({
  authority:z.string().min(1),provider:z.string().min(1),
  destinations:z.array(z.string().refine(isIPv4)).max(64).refine(values=>new Set(values).size===values.length)
}).strict();
type Run = (program:string, ...args:string[]) => string;
const run: Run = (program,...args) => execFileSync(program,args,{ encoding:"utf8",stdio:["ignore","pipe","pipe"],
  timeout:15_000,windowsHide:true }).trim();
const unavailable = (): never => { throw new Error("GitHub host deployment evidence unavailable"); };
const bridgeName = (subject:z.output<typeof network>) => subject.Options?.["com.docker.network.bridge.name"] ?? "br-"+subject.Id.slice(0,12);

export function githubFirewallRules(bridges: readonly string[],egress: string,ingress: string,addresses: readonly string[]) {
  if (egress === ingress || !bridges.includes(egress) || !bridges.includes(ingress) || new Set(bridges).size !== bridges.length ||
      !bridges.every(name => /^[a-zA-Z0-9_-]{1,15}$/u.test(name)) || !addresses.length ||
      new Set(addresses).size !== addresses.length || !addresses.every(isIPv4)) return unavailable();
  return {
    forward:"-A FORWARD -j DOCKER-USER",
    docker:[
      `-A DOCKER-USER -i ${egress} -j M69E_GITHUB_EGRESS`,
      `-A DOCKER-USER -i ${ingress} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN`,
      `-A DOCKER-USER -i ${ingress} -j DROP`,
      ...bridges.filter(name => name !== ingress && name !== egress)
        .map(name => `-A DOCKER-USER -i ${name} ! -o ${name} -j DROP`)
    ],
    host:[
      `-A INPUT -i ${ingress} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`,
      ...bridges.map(name=>`-A INPUT -i ${name} -j DROP`)
    ],
    egress:[...[...addresses].sort().map(address=>`-A M69E_GITHUB_EGRESS -d ${address}/32 -p tcp -m tcp --dport 443 -j RETURN`),
      "-A M69E_GITHUB_EGRESS -j DROP"]
  };
}

export function verifyGitHubFirewall(rules: ReturnType<typeof githubFirewallRules>,execute: Run) {
  const read = (chain:string) => execute("iptables","-w","-S",chain).split(/\r?\n/u).filter(line=>line.startsWith("-A "));
  const inputHooks = read("INPUT").slice(0,rules.host.length);
  if (read("FORWARD")[0] !== rules.forward ||
      JSON.stringify(read("DOCKER-USER").slice(0,rules.docker.length)) !== JSON.stringify(rules.docker) ||
      JSON.stringify(inputHooks) !== JSON.stringify(rules.host) ||
      JSON.stringify(read("M69E_GITHUB_EGRESS")) !== JSON.stringify(rules.egress)) return unavailable();
}

const destinations = {
  edge:["/run/github-edge","/run/github-scope"],
  ordinary:["/run/github-acceptance","/run/github-channel","/run/github-ordinary","/run/github-scope"],
  protectedWorker:["/run/github-acceptance","/run/github-channel","/run/github-scope","/run/github-worker","/var/lib/github-acceptance"]
} as const;

type Mount = z.output<typeof inspectedContainer>["Mounts"][number];
const sharedSources = new Set(["/run/github-scope","/run/github-channel","/run/github-acceptance"]);
export const githubSocketStartupLock = ["flock","--nonblock","--no-fork","/run/github-acceptance/worker.lock"] as const;

export function verifyGitHubEffectiveMounts(mountinfo:string,targets:readonly string[],mode:GitHubObservedHost["mode"] = "linux-filtered") {
  const effective = mountinfo.trim().split(/\r?\n/u).map(line => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (!/^\d+$/u.test(fields[0] ?? "") || separator < 6 || !fields[4]) return unavailable();
    const target = fields[4].replace(/\\([0-7]{3})/gu,(_match,octal:string) => String.fromCharCode(Number.parseInt(octal,8)));
    if (!posix.isAbsolute(target)) return unavailable();
    return { target,propagates:fields.slice(6,separator).some(field=>/^(?:shared|master|propagate_from):/u.test(field)) };
  });
  for (const target of targets) {
    const mounts = effective.filter(entry=>entry.target === target || entry.target.startsWith(target+"/"));
    if (mounts.length !== 1 || mounts[0]?.target !== target ||
        (mode === "linux-filtered" && mounts[0].propagates)) return unavailable();
  }
}
const fixtureSources = ["/opt/agentcontext/apps/api/test/github-deployment-image-fixture.ts",
  "/opt/agentcontext/apps/credential-worker/test/github-read-fixture.ts"];

function sourceIdentity(path:string) {
  const { dev,ino } = statSync(path,{ bigint:true });
  return dev+":"+ino;
}

export function verifyGitHubMountSources(groups: readonly (readonly Mount[])[],mode: GitHubObservedHost["mode"],
  resolve: (path: string) => string = realpathSync.native,identify:(path:string)=>string = sourceIdentity) {
  const shared = new Map<string,string>();
  const seen: { source: string; target: string; ancestry:string[] }[] = [];
  const identities = new Map<string,string>();
  const ancestryOf = (path:string) => {
    const ancestry: string[] = [];
    for (let entry = path; ; entry = posix.dirname(entry)) {
      let identity = identities.get(entry);
      if (!identity) { identity = identify(entry); identities.set(entry,identity); }
      ancestry.push(identity);
      if (entry === "/") return ancestry;
    }
  };
  const overlaps = (parent: string,child: string) => {
    const relative = posix.relative(parent,child);
    return relative === "" || (relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative));
  };
  return groups.map(mounts => mounts.map(mount => {
    if (!["bind","volume"].includes(mount.Type)) return unavailable();
    const dockerDesktopPath = mode === "isolated-fixture" && win32.isAbsolute(mount.Source) && !posix.isAbsolute(mount.Source);
    if (!dockerDesktopPath && !posix.isAbsolute(mount.Source)) return unavailable();
    const source = mode === "linux-filtered" ? resolve(mount.Source) : dockerDesktopPath
      ? "/"+win32.normalize(mount.Source).replaceAll("\\","/").toLowerCase() : posix.normalize(mount.Source);
    if (!posix.isAbsolute(source)) return unavailable();
    const target = mount.Destination;
    if (sharedSources.has(target) || (mode === "isolated-fixture" && fixtureSources.includes(target))) {
      const first = shared.get(target);
      if (first && first !== source) return unavailable();
      shared.set(target,source);
    }
    const ancestry = mode === "linux-filtered" ? ancestryOf(source) : [source];
    for (const prior of seen) {
      const sameShared = source === prior.source && target === prior.target && shared.has(target);
      if (!sameShared && (overlaps(prior.source,source) || overlaps(source,prior.source) ||
          ancestry.includes(prior.ancestry[0]!) || prior.ancestry.includes(ancestry[0]!))) return unavailable();
    }
    seen.push({ source,target,ancestry });
    return { ...mount,Source: source };
  }));
}

function inspectGitHubHost(input:unknown,policyInput:unknown,mode:GitHubObservedHost["mode"],execute:Run,checkFirewall:boolean) {
  const ids = names.parse(input), scope = policy.parse(policyInput);
  if (new Set(Object.values(ids)).size !== 4) return unavailable();
  const inspected = inspectedContainer.array().length(4).parse(JSON.parse(execute("docker","inspect","--type","container",...Object.values(ids))));
  const find = (value:string) => inspected.find(container=>container.Id===value) ?? unavailable();
  const edge = find(ids.edge), ordinary = find(ids.ordinary), worker = find(ids.protectedWorker), mongo = find(ids.mongo);
  const imageIds = [edge,ordinary,worker].map(container => container.Image);
  if (new Set(imageIds).size !== imageIds.length) return unavailable();
  const images = inspectedImage.array().length(imageIds.length)
    .parse(JSON.parse(execute("docker","image","inspect",...imageIds)));
  const revisions = imageIds.map(id => images.find(image => image.Id === id)?.Config.Labels?.[gitHubCandidateLabel]);
  const candidate = revisions[0];
  if (!candidate || !/^[a-f0-9]{40}$/u.test(candidate) || revisions.some(revision => revision !== candidate)) return unavailable();
  const networksOf = (container:typeof edge) => Object.values(container.NetworkSettings.Networks).map(item=>item.NetworkID);
  const allNetworks = [...new Set([edge,ordinary,worker].flatMap(networksOf))];
  if (allNetworks.length !== 5) return unavailable();
  const actual = network.array().length(5).parse(JSON.parse(execute("docker","network","inspect",...allNetworks)));
  const authority = actual.find(item=>item.Name===scope.authority) ?? unavailable();
  const provider = actual.find(item=>item.Name===scope.provider) ?? unavailable();
  const edgeOnly = actual.filter(item=>networksOf(edge).includes(item.Id));
  const edgeOrdinary = edgeOnly.find(item=>networksOf(ordinary).includes(item.Id)) ?? unavailable();
  const edgeProtected = edgeOnly.find(item=>networksOf(worker).includes(item.Id)) ?? unavailable();
  const ingress = edgeOnly.find(item=>item.Id!==edgeOrdinary.Id && item.Id!==edgeProtected.Id) ?? unavailable();
  const member = (item:z.output<typeof network>,expected:readonly string[]) =>
    JSON.stringify(Object.keys(item.Containers ?? {}).sort()) === JSON.stringify([...expected].sort());
  if (!authority.Internal || !edgeOrdinary.Internal || !edgeProtected.Internal || ingress.Internal ||
      !member(authority,[ids.ordinary,ids.protectedWorker,ids.mongo]) || !member(provider,[ids.protectedWorker]) ||
      !member(edgeOrdinary,[ids.edge,ids.ordinary]) || !member(edgeProtected,[ids.edge,ids.protectedWorker]) ||
      !member(ingress,[ids.edge]) || !mongo.State.Running ||
      networksOf(mongo).length !== 1 || networksOf(mongo)[0] !== authority.Id) return unavailable();
  let rules: ReturnType<typeof githubFirewallRules> | undefined;
  if (mode === "linux-filtered") {
    if (provider.Internal || Object.keys(mongo.HostConfig.PortBindings ?? {}).length) return unavailable();
    rules = githubFirewallRules([authority,edgeOrdinary,edgeProtected,provider,ingress].map(bridgeName),
      bridgeName(provider),bridgeName(ingress),scope.destinations);
    if (checkFirewall) verifyGitHubFirewall(rules,execute);
  } else if (!provider.Internal || scope.destinations.length) return unavailable();

  const volumePaths = new Map<string,string>();
  const mountsFor = (container:typeof edge) => container.Mounts.map(mount => {
    if (mount.Type !== "volume" || posix.isAbsolute(mount.Source)) return mount;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/u.test(mount.Source)) return unavailable();
    let source = volumePaths.get(mount.Source);
    if (!source) {
      source = execute("docker","volume","inspect","--format","{{.Mountpoint}}",mount.Source);
      if (!posix.isAbsolute(source)) return unavailable();
      volumePaths.set(mount.Source,source);
    }
    return { ...mount,Source:source };
  });
  const [edgeMounts,ordinaryMounts,workerMounts] = verifyGitHubMountSources([edge,ordinary,worker].map(mountsFor),mode);
  const workload = (name:keyof typeof destinations,item:typeof edge,mounted:Mount[]) => {
    const config = item.HostConfig;
    const ports = Object.keys(config.PortBindings ?? {});
    if (!item.State.Running || !config.ReadonlyRootfs || config.Privileged || config.PidMode === "host" ||
        (config.CapAdd?.length ?? 0) !== 0 || !config.CapDrop?.includes("ALL") ||
        !config.SecurityOpt?.includes("no-new-privileges:true") ||
        (name === "edge" ? ports.length !== 1 || ports[0] !== "8443/tcp" : ports.length !== 0)) return unavailable();
    if (mode === "linux-filtered") {
      const entry = name === "protectedWorker" ? "worker" : name;
      const role = name === "protectedWorker" ? "protected" : name;
      const expected = ["/bin/sh","-ec",'while [ ! -f /run/github-scope/start ]; do sleep 1; done; exec "$@"',
        "github-"+role,...(name === "protectedWorker" ? githubSocketStartupLock : []),
        "node","--import","tsx/esm","apps/api/src/github-acceptance-"+entry+".ts"];
      if (JSON.stringify(item.Config.Entrypoint) !== JSON.stringify(expected)) return unavailable();
    }
    const declared = new Set<string>(destinations[name]);
    const extras = mode === "isolated-fixture" && name !== "edge"
      ? ["/opt/agentcontext/apps/api/test/github-deployment-image-fixture.ts","/opt/agentcontext/apps/credential-worker/test/github-read-fixture.ts",
          ...(name === "protectedWorker" ? ["/run/vault"] : [])] : [];
    const target = new Set(item.Mounts.map(mount=>mount.Destination));
    if (target.size !== item.Mounts.length || [...declared].some(path=>!target.has(path)) ||
        item.Mounts.some(mount=>(!declared.has(mount.Destination) && !extras.includes(mount.Destination)) ||
          mount.RW !== (name==="protectedWorker" && ["/run/github-acceptance","/var/lib/github-acceptance"].includes(mount.Destination)) ||
          (mode === "linux-filtered" && mount.Type === "bind" && !["private","rprivate"].includes(mount.Propagation ?? "")))) return unavailable();
    const mountinfo = mode === "isolated-fixture"
      ? execute("docker","exec",item.Id,"cat","/proc/self/mountinfo")
      : execute("cat","/proc/"+(item.State.Pid || unavailable())+"/mountinfo");
    verifyGitHubEffectiveMounts(mountinfo,[...target],mode);
    const mounts = mounted.map(mount=>[mount.Destination,mount.Type,hash(mount.Source),mount.RW] as const)
      .sort((a,b)=>a[0].localeCompare(b[0]));
    return { container:item.Id,image:item.Image,uid:item.Config.User,mounts:hash(mounts) };
  };
  const host = githubObservedHost.parse({
    mode,candidate,edge:workload("edge",edge,edgeMounts!),ordinary:workload("ordinary",ordinary,ordinaryMounts!),
    protectedWorker:workload("protectedWorker",worker,workerMounts!),
    networkPolicyDigest:hash([mode,mongo.Id,mongo.Image,
      ...[ingress,edgeOrdinary,edgeProtected,authority,provider].map(net=>[net.Id,net.Internal,bridgeName(net)]),rules ?? null])
  });
  return { host,rules };
}

export function observeGitHubHost(input:unknown,policy:unknown,mode:GitHubObservedHost["mode"],execute:Run = run) {
  return inspectGitHubHost(input,policy,mode,execute,true).host;
}

async function main() {
  const [operation,idsFile,policyFile,evidenceFile,keyFile] = process.argv.slice(2);
  if (!operation || !idsFile || !policyFile) return unavailable();
  const read = async (file:string): Promise<unknown> => JSON.parse(await readFile(file,"utf8")) as unknown;
  const ids = await read(idsFile), settings = await read(policyFile);
  if (operation === "firewall" && !evidenceFile && !keyFile) {
    const { rules } = inspectGitHubHost(ids,settings,"linux-filtered",run,false);
    return console.log(JSON.stringify(rules));
  }
  const host = observeGitHubHost(ids,settings,"linux-filtered");
  if (operation === "inspect" && !evidenceFile && !keyFile) return console.log(JSON.stringify(host));
  if (operation !== "attest" || !evidenceFile || !keyFile) return unavailable();
  const key = createPrivateKey(await readFile(keyFile));
  if (key.asymmetricKeyType !== "ed25519") return unavailable();
  const evidence = githubActivationEvidence.parse({
    ...z.record(z.string(),z.unknown()).parse(await read(evidenceFile)),host,observedAt:Date.now()
  });
  const signature = sign(null,Buffer.from(canonicalJson(["agentcontext-github-isolation-evidence-v3",evidence])),key).toString("base64url");
  console.log(JSON.stringify({ ...evidence,signature }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main().catch(() => {
  console.error("GitHub host inspection or attestation rejected");
  process.exitCode = 1;
});
