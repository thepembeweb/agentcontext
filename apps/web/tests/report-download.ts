import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import type {} from "./protected-read-fixture";

export async function downloadReport(page: Page, version: number, id: string) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export version " + version }).click()]);
  expect(file.suggestedFilename()).toBe(id + "-v" + version + ".json");
  const data = JSON.parse(await readFile((await file.path())!, "utf8"));
  expect(data).toMatchObject({ artifactId: id, version, schemaVersion: 1, format: "json" });
  return data;
}
export async function holdExport(page: Page, gate: string, version = 1) {
  await page.evaluate(id => window.protectedReads.arm("export", id), gate);
  await page.getByRole("button", { name: "Export version " + version }).click();
  await page.evaluate(id => window.protectedReads.whenEntered(id), gate);
}
export async function releaseExport(page: Page, gate: string) {
  await page.evaluate(id => window.protectedReads.release(id, "success"), gate);
  await expect.poll(() => page.evaluate(id => window.protectedReads.state(id), gate)).toMatchObject({ aborted:true, completed:true });
}
