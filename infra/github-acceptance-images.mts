import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname,"..");
const targets = ["edge","ordinary","protected"] as const;
export const gitHubCandidateLabel = "org.opencontainers.image.revision";

const git = (...args: string[]) => execFileSync("git",args,{ cwd: root,encoding: "utf8",windowsHide: true }).trim();

export function gitHubCandidate() {
  const candidate = git("rev-parse","--verify","HEAD^{commit}");
  if (!/^[a-f0-9]{40}$/u.test(candidate) || git("status","--porcelain","--untracked-files=all")) {
    throw new Error("GitHub acceptance requires an exact, clean candidate checkout");
  }
  return candidate;
}

function build() {
  const candidate = gitHubCandidate();
  const directory = mkdtempSync(join(tmpdir(),"m69e-build-"));
  const archive = join(directory,"candidate.tar");
  try {
    git("archive","--format=tar","--output="+archive,candidate);
    for (const target of targets) {
      const context = openSync(archive,"r");
      try {
        execFileSync("docker",["build","--file","infra/github-acceptance.Dockerfile","--target",target,
          "--label",gitHubCandidateLabel+"="+candidate,"--tag","agentcontext-github-"+target+":"+candidate,"-"],
        { cwd: root,stdio: [context,"inherit","inherit"],windowsHide: true });
      } finally { closeSync(context); }
    }
  } finally {
    rmSync(archive,{ force: true });
    rmdirSync(directory);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) build();
