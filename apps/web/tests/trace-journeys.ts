import { expect, type Locator, type Page } from "@playwright/test";

export async function readTimeline(page: Page, inspect?: (rows: Locator) => Promise<void>) {
  const timeline = page.getByRole("heading", { name: "Execution timeline" }).locator("..").locator("..");
  const events = new Set<string>();
  for (;;) {
    const rows = timeline.locator("tbody tr");
    await expect(rows.first()).toBeVisible();
    for (const name of await rows.locator("td:nth-child(2)").allTextContents()) events.add(name);
    if (inspect) await inspect(rows);
    const next = timeline.getByRole("button", { name: "Next observations" });
    if (!(await next.count())) break;
    const first = await rows.first().locator("button").innerText();
    await next.click();
    await expect(rows.first()).toBeVisible();
    await expect(rows.first().locator("button")).not.toHaveText(first);
  }
  return events;
}
