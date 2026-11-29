import type { Connector, ConnectorResource } from "@agentcontext/domain";

export const simulatedResources = {
  github: [{ providerResourceId: "repo-checkout", name: "Checkout repository", kind: "repository" },
    { providerResourceId: "repo-inventory", name: "Inventory repository", kind: "repository" }],
  jira: [{ providerResourceId: "project-checkout", name: "Checkout project", kind: "project" },
    { providerResourceId: "project-inventory", name: "Inventory project", kind: "project" }],
  confluence: [{ providerResourceId: "space-checkout", name: "Checkout space", kind: "space" },
    { providerResourceId: "space-inventory", name: "Inventory space", kind: "space" },
    { providerResourceId: "page-checkout-architecture", name: "Checkout architecture page", kind: "page" },
    { providerResourceId: "tree:page-checkout-architecture", name: "Checkout architecture page tree", kind: "page-tree" },
    { providerResourceId: "page-inventory-operations", name: "Inventory operations page", kind: "page" },
    { providerResourceId: "tree:page-inventory-operations", name: "Inventory operations page tree", kind: "page-tree" }]
} as const;

/** Exact upstream fixtures for the older M2 synthetic locators. No URL is fetched. */
export function personalSourceInventory(connector: Connector): ConnectorResource[] {
  const extra: Record<Connector["provider"], string[]> = {
    github: ["demo/repo", "demo/checkout"], jira: ["DEMO"],
    confluence: ["architecture", "checkout", "docs", "new", "old", "origin", "page"].map(page => "https://example.test/" + page)
  };
  const kind = connector.provider === "github" ? "repository" : connector.provider === "jira" ? "project" : "page";
  return [...simulatedResources[connector.provider], ...(connector.provider === "confluence" ?
    [{ kind: "page-tree" as const, name: "Checkout page tree", providerResourceId: "tree:https://example.test/checkout" }] : []), ...extra[connector.provider].map(id => ({ kind, name: id, providerResourceId: id } as const))]
    .map((row, i) => ({ ...row, connectorId: connector.id, installationId: "sim-" + connector.id,
      id: connector.id + "-resource-" + i, capabilities: ["read"] }));
}
