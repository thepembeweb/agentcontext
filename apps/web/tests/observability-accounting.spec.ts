import { test, expect, type Page } from "@playwright/test";
import type { renderAccounting } from "./render-accounting-fixture";
import type { RunSummary } from "@agentcontext/contracts";
async function render(page: Page, props: Parameters<typeof renderAccounting>[0]) {
  await page.evaluate(async (props) => {
    const path = "/tests/render-accounting-fixture.ts";
    const fixture: typeof import("./render-accounting-fixture") = await import(path);
    fixture.renderAccounting(props);
  }, props);
}

const settled = { limit: 100, consumed: 12, reserved: 0, available: 88, unknownUsage: false, overflow: false };

test("execution accounting reports known spend, reservations and overflow independently for each unit", async ({
  page
}) => {
  await page.goto("/");
  async function show(tokens: Partial<RunSummary["budget"]["tokens"]>, usageOverflow = false) {
    const budget: RunSummary["budget"] = {
      revision: 1,
      tokens: { ...settled, ...tokens },
      costUsdMicros: { ...settled, consumed: 0, available: 100 },
      usageOverflow
    };
    await render(page, { budget });
  }
  const tokens = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Tokens" }) });
  const cost = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "USD micros" }) });
  await show({});
  await expect(tokens.getByRole("cell")).toHaveText(["12", "0", "88", "Settled to date"]);
  await expect(cost.getByRole("cell")).toHaveText(["0", "0", "100", "Settled to date"]);
  await show({ unknownUsage: true });
  await expect(tokens.getByRole("cell")).toHaveText(["12", "0", "88", "Unknown usage"]);
  await show({ reserved: 20, available: 68, unknownUsage: true });
  await expect(tokens.getByRole("cell")).toHaveText(["12", "20", "68", "Unknown usage · Outstanding reservation"]);
  await show({ consumed: null, reserved: null, overflow: true });
  await expect(tokens.getByRole("cell").first()).toHaveText("Unavailable");
  await expect(tokens).toContainText("Accounting overflow");
  await expect(cost).toContainText("Settled to date");
  await show({}, true);
  for (const row of [tokens, cost]) {
    await expect(row).toContainText("Accounting overflow");
    await expect(row).not.toContainText("Settled to date");
  }
});

test("captured evaluation measures preserve unavailable usage and a measured zero", async ({ page }) => {
  const measures = {
    tokens: null,
    costUsdMicros: 0,
    elapsedMs: 42,
    logicalInvocations: 1,
    admittedAttempts: 1,
    jiraEntries: 0,
    jiraEffects: 0
  };
  await page.goto("/");
  await render(page, { measures });
  const panel = page.getByRole("region", { name: "Captured evaluation measures" });
  await expect(
    panel
      .locator("dt")
      .filter({ hasText: /^tokens$/ })
      .locator("..")
      .locator("dd")
  ).toHaveText("Unavailable");
  await expect(panel.locator("dt").filter({ hasText: /cost/i }).locator("..").locator("dd")).toHaveText("0");
});
