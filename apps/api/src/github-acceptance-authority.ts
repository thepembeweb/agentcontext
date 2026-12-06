import { closeSync,constants,fstatSync,openSync,readSync } from "node:fs";
import { lstat,unlink } from "node:fs/promises";
import { createConnection } from "node:net";

export function pinGitHubAuthorityFile(path: string) {
  function read() {
    const descriptor = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || stat.size < 1 || stat.size > 65_536 ||
          (process.platform !== "win32" && (stat.mode & 0o022) !== 0)) throw new Error("Unsafe GitHub deployment input");
      const bytes = Buffer.alloc(stat.size+1);
      const length = readSync(descriptor,bytes);
      if (length !== stat.size) throw new Error("GitHub deployment input changed during read");
      return bytes.subarray(0,length);
    } finally { closeSync(descriptor); }
  }
  const value = read();
  return { value,current: () => {
    try { return read().equals(value); }
    catch { return false; }
  } };
}

export async function prepareGitHubSocket(path: string) {
  const inspect = async () => {
    try { return await lstat(path); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  };
  const initial = await inspect();
  if (!initial) return;
  const unavailable = () => new Error("GitHub workload socket is occupied");
  if (!initial.isSocket() || initial.uid !== process.getuid?.() || initial.nlink !== 1) throw unavailable();
  const refused = await new Promise<boolean>(resolve => {
    const socket = createConnection(path);
    socket.once("connect",() => { socket.destroy(); resolve(false); });
    socket.once("error",error => resolve("code" in error && error.code === "ECONNREFUSED"));
    socket.setTimeout(1000,() => { socket.destroy(); resolve(false); });
  });
  const latest = await inspect();
  if (!refused || !latest?.isSocket() || initial.dev !== latest.dev || initial.ino !== latest.ino ||
      initial.ctimeMs !== latest.ctimeMs || initial.uid !== latest.uid) throw unavailable();
  await unlink(path);
}
