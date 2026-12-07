import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

export async function ledgerRoot(root: string) {
  if (!isAbsolute(root) || normalize(root) !== root || await realpath(root) !== root) throw new Error("Invalid acceptance ledger root");
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error("Unsafe acceptance ledger root");
}

export async function syncDirectory(root: string) {
  if (process.platform === "win32") return;
  const dir = await open(root,"r");
  try { await dir.sync(); } finally { await dir.close(); }
}

const noFollow = constants.O_NOFOLLOW ?? 0;
export async function exclusive(root: string,name: string,value: string) {
  const handle = await open(join(root,name),constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow,0o600);
  // A partial write is a consumed claim. Never unlink a claim after an uncertain write.
  try { await handle.writeFile(value,"utf8"); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(root);
}

export async function readSeal(root: string,name: string) {
  const path = join(root,name);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== 64 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) throw new Error("Unsafe campaign seal");
  const file = await open(path,constants.O_RDONLY | noFollow);
  try { return await file.readFile("utf8"); }
  finally { await file.close(); }
}
