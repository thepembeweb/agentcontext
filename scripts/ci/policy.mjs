export const fullGroups = Object.freeze(["offline", "persistence", "knowledge", "queue", "credentials", "browser"]);
export const browserShards = Object.freeze(["mock-1", "mock-2", "simulated-1", "simulated-2"]);
export const shaPattern = /^[0-9a-f]{40}$/;
export const policyPaths = [".github/workflows", ".github/actions", "scripts/ci", "turbo.json"];
export const workflowPath = ".github/workflows/ci-acceptance.yml";

export function requiredJobs(groups, shards) {
  if (!Array.isArray(groups) || !groups.length || new Set(groups).size !== groups.length ||
      !groups.every(group => fullGroups.includes(group)) ||
      JSON.stringify(shards) !== JSON.stringify(groups.includes("browser") ? browserShards : [])) {
    throw new Error("Invalid required groups or browser shards");
  }
  return groups.flatMap(group => group === "browser"
    ? shards.map(shard => "suites / browser (" + shard + ")")
    : ["suites / " + group]);
}
