import { execFileSync } from "node:child_process";

export function git(args, cwd) {
  const bytes = execFileSync("git", ["--no-replace-objects", ...args], { cwd, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
