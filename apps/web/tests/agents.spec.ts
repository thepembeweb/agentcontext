import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.getByTestId("runtime-mode")).toHaveText(`${testInfo.project.name} mode`);
  const health = await page.evaluate(async () => {
    const response = await fetch("/api/v1/health");
    return response.json() as Promise<{ mode: string }>;
  });
  expect(health.mode).toBe(testInfo.project.name);
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await page.getByRole("button", { name: "Reset demo" }).click();
  await expect(page.getByRole("button", { name: "Reset demo" })).toBeEnabled();
});

test("lists seeded agents and creates a subsequent read", async ({ page }) => {
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Checkout Knowledge")).toBeVisible();

  await page.getByLabel("Agent name").fill("E2E Investigator");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("E2E Investigator")).toBeVisible();
  await page.getByRole("button", { name: "Reset demo" }).click();
  await expect(page.getByText("E2E Investigator")).not.toBeVisible();
});

test("rejects invalid input with a typed error", async ({ page }) => {
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("alert")).toContainText("BAD_REQUEST");
});
