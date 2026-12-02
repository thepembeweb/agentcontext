import { stdin, stdout } from "node:process";

export async function passwordPrompt(prompt: string): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Bootstrap requires an interactive terminal");
  stdout.write(prompt);
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let password = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") {
          cleanup();
          reject(new Error("Bootstrap cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(password);
          return;
        }
        if (character === "\u007f" || character === "\b") password = password.slice(0, -1);
        else if (character >= " " && character !== "\u007f" && password.length < 129) password += character;
      }
    };
    stdin.on("data", onData);
  });
}
