import { expect, type Page, type TestInfo } from "@playwright/test";
import { navigate } from "./management-journeys";
export const durationQuestion = "Why has checkout Lambda duration increased?";
export const knowledgeQuestion = "Which service handles checkout order processing?";
export async function selectAgent(page: Page, kind: "lambda" | "knowledge") {
  await navigate(page, "My Agents");
  await page
    .getByLabel("Agent profile")
    .selectOption(kind === "lambda" ? "agent-lambda-investigator" : "agent-knowledge-assistant");
  await expect(page.getByText("Ready to execute", { exact: true })).toBeVisible();
}
export async function sendQuestion(page: Page, question: string) {
  await page.getByLabel("Question", { exact: true }).fill(question);
  await page.getByRole("button", { name: "Send question" }).click();
}
export async function resultJourney(page: Page, kind: "lambda" | "knowledge", mode: string, info?: TestInfo) {
  const prompt = kind === "lambda" ? durationQuestion : knowledgeQuestion;
  await selectAgent(page, kind);
  await sendQuestion(page, prompt);
  const result = page.locator(".run-result");
  await expect(
    result.getByRole("heading", { name: kind === "lambda" ? "Investigation report" : "Knowledge answer" })
  ).toBeVisible();
  await expect(result).toContainText(mode === "mock" ? "Browser replay" : "Simulated graph");
  if (mode === "simulated" && kind === "lambda") {
    const chart = result.locator("figure").first();
    await expect(chart.getByRole("img")).toBeVisible();
    await expect(chart).toContainText("Milliseconds");
    await chart.locator("summary").click();
    await expect(chart.getByRole("columnheader", { name: /utc bucket/i })).toBeVisible();
    if (info) await info.attach("lambda-chart", { body: await chart.screenshot(), contentType: "image/png" });
  } else if (mode === "simulated") {
    await result.getByRole("button", { name: "Inspect citation" }).first().click();
    const citation = result.getByRole("region", { name: "Exact citation" });
    await expect(citation).toContainText("Revision");
    await expect(citation).toContainText("Chunk");
    if (info) await info.attach("knowledge-citation", { body: await result.screenshot(), contentType: "image/png" });
  } else {
    await expect(result.getByRole("button", { name: "Inspect citation" })).toHaveCount(0);
    await expect(result.locator("svg")).toHaveCount(0);
    if (info) await info.attach("browser-replay", { body: await result.screenshot(), contentType: "image/png" });
  }
  await navigate(page, "Executions");
  const row = page.locator(".clean-list button").filter({ hasText: "succeeded" }).first();
  await row.click();
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.locator(".run-result")).toBeVisible();
  await page
    .locator("summary")
    .filter({ hasText: /Execution trace/ })
    .click();
  await expect(page.locator("details[open] ol")).toContainText("queued");
  await expect(page.locator("details[open] ol")).toContainText("succeeded");
  await expect(page.getByLabel("Correlated observations")).toContainText("retained");
  if (mode === "simulated") await expect(page.locator("details[open] ol")).toContainText("tool-succeeded");
}
