import { expect, test } from "@playwright/test";
import { login, logout } from "./management-journeys";
import { waitForAppReady } from "./readiness";

declare global {
  interface Window {
    connectorDelay: { before: number; release(): void };
    retireConnector(): Promise<void>;
    resumeConnectorList(): void;
    confirmExpiredGrant(): Promise<string>;
    restoredExpiredGrant: boolean;
  }
}

test("creates and revokes a personal resource grant and clears details on identity change", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  const name = "Governance browser repository";
  await page.getByLabel("Connector name", { exact: true }).fill(name);
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("github");
  await page.getByRole("button", { name: "Create connector", exact: true }).click();
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: name + " (github, active)", exact: true }) }).last();
  await card.locator("summary").click();
  await card.getByRole("combobox", { name: "Delegate", exact: true }).selectOption("user-sam");
  await card.getByLabel("Resource and capability").selectOption({ label: "repo-checkout · read" });
  const expiry = new Date(Date.now() + 3600000);
  await card.getByLabel("Expires at (local time)").fill(new Date(+expiry - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
  await card.getByRole("button", { name: "Grant interactive access" }).click();
  await expect(card.getByRole("button", { name: "Revoke access" })).toBeVisible();
  await expect(card).toContainText("Credential version");
  await card.screenshot({ path: info.outputPath("m4.09a-personal-credential.png") });
  await card.getByRole("button", { name: "Revoke access" }).click();
  await expect(card.getByText(/user-sam.*Revoked/)).toBeVisible();
  await expect(card.getByRole("button", { name: "Revoke access" })).toHaveCount(0);
  await logout(page);
  await login(page, "sam");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Sources", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: name + " (github, active)" })).toHaveCount(0);
  await expect(page.getByText(/user-sam.*Revoked/)).toHaveCount(0);
});

test("discards a delayed active grant at expiry, recovers its history and clears it on session loss", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  const name = "Exclusive expiry browser repository";
  await page.getByLabel("Connector name", { exact: true }).fill(name);
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("github");
  const created = page.waitForResponse(r => r.url().endsWith("/connectors") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Create connector", exact: true }).click();
  const { data } = await (await created).json() as { data: { id: string } };
  const path = "/api/v1/workspaces/workspace-checkout/connectors/" + data.id + "/governance";
  await page.evaluate(async path => {
    const csrf = document.cookie.split("; ").find(c => c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
    const initial = await (await fetch(path)).json() as { data: { observedAt: number } };
    const grant = await fetch(path + "/grants", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ principalId: "user-sam", expectedRevision: 0, authorisation: { kind: "delegation", purposes: ["interactive"] },
        target: { providerResourceId: "repo-checkout", capability: "read", region: null }, expiresAt: initial.data.observedAt + 8000 }) });
    if (grant.status !== 201) throw new Error("Grant creation failed");
  }, path);
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: name + " (github, active)", exact: true }) }).last();
  await card.locator("summary").click();
  await expect(card.getByText(/user-sam.*Delegation.*Active/)).toBeVisible();
  await page.evaluate(path => {
    const original = window.fetch.bind(window);
    const hold = new Promise<void>(release => { window.connectorDelay = { before: 0, release }; });
    let failRefresh = true;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (new URL(response.url).pathname !== path) return response;
      if (window.connectorDelay.before === 0) {
        window.connectorDelay.before++;
        await hold;
      } else if (failRefresh) {
        failRefresh = false;
        throw new TypeError("Transient refresh failure");
      }
      return response;
    };
    window.confirmExpiredGrant = async () => {
      const row = await (await original(path)).json() as { data: { grants: { effectiveStatus: string }[] } };
      return row.data.grants[0]!.effectiveStatus;
    };
  }, path);
  await expect.poll(() => page.evaluate(() => window.connectorDelay.before)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.confirmExpiredGrant()), { timeout: 12000 }).toBe("expired");
  await expect(card.getByRole("button", { name: "Revoke access" })).toHaveCount(0);
  await page.evaluate(() => {
    window.restoredExpiredGrant = false;
    new MutationObserver(() => {
      if (document.body.textContent?.includes("Delegation · Active")) window.restoredExpiredGrant = true;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
    window.connectorDelay.release();
  });
  await expect(card.getByText(/user-sam.*Delegation.*Expired/)).toBeVisible();
  expect(await page.evaluate(() => window.restoredExpiredGrant)).toBe(false);
  await expect(card.getByRole("button", { name: "Revoke access" })).toHaveCount(0);
  await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find(c => c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
    const response = await fetch("/api/v1/auth/logout", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" });
    if (response.status !== 204) throw new Error("Session revocation failed");
  });
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(page.getByText(/user-sam.*Delegation/)).toHaveCount(0);
});

test("discards delayed governance and resource lists after retirement and workspace change", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "maya");
  const workspace = page.getByRole("combobox", { name: "Workspace", exact: true });
  await workspace.selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  const name = "Delayed credential response";
  await page.getByLabel("Connector name", { exact: true }).fill(name);
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("github");
  const created = page.waitForResponse(r => r.url().endsWith("/connectors") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Create connector", exact: true }).click();
  const { data } = await (await created).json() as { data: { id: string } };
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: name + " (github, active)", exact: true }) }).last();
  await card.locator("summary").click();
  await expect(card.getByRole("option", { name: "repo-checkout · read" })).toBeAttached();
  await page.evaluate(async id => {
    const fetchNow = window.fetch.bind(window);
    const scope = "/api/v1/workspaces/workspace-checkout/connectors";
    const path = scope + "/" + id + "/governance";
    const delayed = new Map<string, () => void>();
    const state = { before: 0, release: () => { for (const resolve of delayed.values()) resolve(); delayed.clear(); } };
    Object.assign(window, { connectorDelay: state });
    window.fetch = async (...args) => {
      const response = await fetchNow(...args);
      const url = new URL(response.url);
      if (url.pathname === scope || url.pathname === path) {
        state.before++;
        await new Promise<void>(resolve => delayed.set(url.pathname, resolve));
      }
      return response;
    };
    Object.assign(window, { retireConnector: async () => {
      const csrf = document.cookie.split("; ").find(c => c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
      const send = (suffix: string, body: object) => fetchNow(path + suffix, { method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
      const retire = await send("/revoke", { expectedRevision: 0 });
      if (retire.status !== 200) throw new Error("Retirement was rejected");
      const stale = await send("/grants", { expectedRevision: 0, principalId: "user-sam",
        target: { providerResourceId: "repo-checkout", capability: "read", region: null },
        expiresAt: Date.now() + 3600000, authorisation: { kind: "delegation", purposes: ["interactive"] } });
      if (stale.ok) throw new Error("Obsolete grant was accepted");
    } });
  }, data.id);
  await expect.poll(() => page.evaluate(() => window.connectorDelay.before)).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => window.retireConnector());
  await expect(page.getByRole("option", { name: "repo-checkout · read" })).toHaveCount(0);
  const alternate = (await workspace.locator("option").evaluateAll(options =>
    options.map(o => (o as HTMLOptionElement).value).filter(v => v && v !== "workspace-checkout")))[0]!;
  await workspace.selectOption(alternate);
  await page.evaluate(() => window.connectorDelay.release());
  await expect(page.getByRole("heading", { name: name + " (github, active)" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "repo-checkout · read" })).toHaveCount(0);
});

test("reopens current personal details after a slow inventory refresh and clears them on simulation reset", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  const name = "Inventory refresh recovery";
  await page.getByLabel("Connector name", { exact: true }).fill(name);
  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("github");
  await page.getByRole("button", { name: "Create connector", exact: true }).click();
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: name + " (github, active)", exact: true }) }).last();
  await card.locator("summary").click();
  const target = card.getByRole("option", { name: "repo-checkout · read" });
  await expect(target).toBeAttached();
  await page.getByLabel("Source name", { exact: true }).fill("Unsaved import");
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    const hold = new Promise<void>(resolve => { window.resumeConnectorList = resolve; });
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (new URL(response.url).pathname.endsWith("/connectors")) await hold;
      return response;
    };
  });
  await expect(card).toHaveCount(0);
  await expect(target).toHaveCount(0);
  await page.evaluate(() => window.resumeConnectorList());
  await expect(target).toBeAttached({ timeout: 10000 });
  await expect(page.getByLabel("Source name", { exact: true })).toHaveValue("Unsaved import");
  await page.evaluate(async () => {
    const headers = { "content-type": "application/json" };
    const admin = await fetch("/api/v1/auth/login", { method: "POST", headers,
      body: JSON.stringify({ email: "olivia@example.test", password: "Synthetic-demo-password-2026!" }) });
    if (!admin.ok) throw new Error("Administrator session unavailable");
    const { data } = await admin.json() as { data: { csrfToken: string } };
    const {data:lab} = await (await fetch("/api/v1/demo/scenarios")).json();
    const reset = await fetch("/api/v1/demo/reset", { method: "POST", headers: { ...headers, "x-csrf-token": data.csrfToken }, body: JSON.stringify({expectedGeneration:lab.generation,expectedRevision:lab.revision}) });
    if (reset.status !== 204) throw new Error("Simulation reset failed");
  });
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(target).toHaveCount(0);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Sources", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
