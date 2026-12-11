import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

function removeBuildDirectory(directory: string) {
  const resolved = realpathSync(directory);
  if (dirname(resolved) !== realpathSync(tmpdir()) || !basename(resolved).startsWith("m69e-build-")) {
    throw new Error("GitHub image build cleanup path is outside the disposable directory");
  }
  rmSync(resolved,{ recursive: true });
}

function build() {
  const candidate = gitHubCandidate();
  const directory = mkdtempSync(join(tmpdir(),"m69e-build-"));
  const archive = join(directory,"candidate.tar");
  const context = join(directory,"context");
  try {
    git("archive","--format=tar","--output="+archive,candidate);
    mkdirSync(context);
    // Docker applies its Dockerfile-specific ignore rules to the extracted local context.
    execFileSync("tar",["-xf",archive,"-C",context],{ windowsHide: true });
    for (const target of targets) {
      execFileSync("docker",["build","--file","infra/github-acceptance.Dockerfile","--target",target,
        "--label",gitHubCandidateLabel+"="+candidate,"--tag","agentcontext-github-"+target+":"+candidate,"."],
      { cwd: context,stdio: ["ignore","inherit","inherit"],windowsHide: true });
    }
  } finally { removeBuildDirectory(directory); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) build();
