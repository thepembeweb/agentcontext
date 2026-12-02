import { expect, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";

export const root = "/api/v1/workspaces/workspace-platform";
export const governance = root + "/connectors/connector-northstar-aws/governance";
export async function request(page: Page, path: string, body?: unknown, csrf = true, method = body === undefined ? "GET" : "POST") {
  return page.evaluate(async ({ path, body, csrf, method }) => {
    const token = document.cookie.split("; ").find(v => v.startsWith("agentcontext_csrf="))?.split("=")[1];
    const response = await fetch(path, { credentials: "same-origin", method,
      headers: { "content-type": "application/json", ...(csrf && token && { "x-csrf-token": token }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as unknown };
  }, { path, body, csrf, method });
}
export async function grantCheckout(page: Page, principalId: string, lifetimeMs = 86_400_000) {
  let access = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page, governance)).body).data;
  for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
    const response = await request(page, governance + "/grants", { expectedRevision: access.revision, principalId,
      authorisation: { kind: "background-consent", agentProfileId: "agent-lambda-investigator", agentProfileVersionId: "agent-lambda-investigator-v2",
        selectionRevision: 0, delegationId: null }, expiresAt: access.observedAt + lifetimeMs, target });
    expect(response.status).toBe(201);
    access = apiContract.createConnectorGrant.responses[201].parse(response.body).data;
  }
  return access;
}
