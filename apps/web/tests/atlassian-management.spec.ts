import { expect, test } from "@playwright/test";
import { login, navigate } from "./management-journeys";
import { waitForAppReady } from "./readiness";

test("shows gated Atlassian management when the protected workload is absent", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await navigate(page, "Atlassian");
  await expect(page.getByRole("heading", { name: "Atlassian", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("protected Atlassian management workload is unavailable");
  await expect(page.getByRole("button", { name: "Start Jira setup" })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh Atlassian status" }).click();
  await expect(page.getByRole("alert")).toContainText("protected Atlassian management workload is unavailable");
  await page.locator("main").screenshot({ path: info.outputPath("atlassian-management-gated.png") });
});

test("clears an invalid callback fragment and offers enrollment recovery", async ({ page }, info) => {
  await page.goto("/#atlassian-return?workspace=workspace-platform&handle=invalid");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await expect(page.getByRole("heading", { name: "Atlassian", exact: true })).toBeVisible();
  await expect(page.getByText("The OAuth return is unavailable for this workspace.")).toBeVisible();
  await expect(page).not.toHaveURL(/atlassian-return/u);
  await expect(page.getByRole("button", { name: "Continue Atlassian authorization" })).toHaveCount(0);
});
