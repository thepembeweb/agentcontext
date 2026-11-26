import { expect, type Page } from "@playwright/test";

export async function waitForAppReady(page: Page, mode: string) {
  await expect(page.getByTestId("app-ready")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("runtime-mode")).toHaveText(`${mode} mode`);
}
