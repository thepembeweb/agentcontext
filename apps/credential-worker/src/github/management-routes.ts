import { githubManagementContract as contract } from "@agentcontext/contracts";

type Operation = keyof typeof contract;
const operations = Object.keys(contract) as Operation[];
const connectorPart = /^[a-zA-Z0-9_.-]{1,128}$/u;
export const githubSetupCallbackPath = "/github/setup";

export function githubManagementOperation(method: string | undefined, pathname: string) {
  for (const key of operations) {
    const { method: expectedMethod, path } = contract[key];
    if (method !== expectedMethod) continue;
    if (pathname === path) return { key, params: {} };
    const [before, after] = path.split(":connectorId");
    if (!before || after === undefined || !pathname.startsWith(before) || !pathname.endsWith(after)) continue;
    const connectorId = pathname.slice(before.length, pathname.length - after.length);
    if (connectorPart.test(connectorId)) return { key, params: { connectorId } };
  }
  return null;
}
