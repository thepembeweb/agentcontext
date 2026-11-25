import { expect, test } from "@playwright/test";

test("lists seeded agents and creates a subsequent read", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Checkout Knowledge")).toBeVisible();

  await page.getByLabel("Agent name").fill("E2E Investigator");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("E2E Investigator")).toBeVisible();
});

test("rejects invalid input with a typed error", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("alert")).toContainText("BAD_REQUEST");
});
