import { expect, test } from "@playwright/test";
import { loadScenario, login, navigate } from "./management-journeys";
import { durationQuestion, knowledgeQuestion, selectAgent, sendQuestion } from "./execution-journeys";

for (const kind of ["lambda","knowledge"] as const)
test("native " + kind + " evidence in Trace Explorer", async ({page}, info) => {
  test.skip(info.project.name !== "simulated", "Requires the native graph.");
  await page.goto("/"); await login(page,"daniel");
  await loadScenario(page, kind === "lambda" ? "lambda-investigation" : "knowledge-assistant");
  try {
    await selectAgent(page,kind); await sendQuestion(page, kind === "lambda" ? durationQuestion : knowledgeQuestion);
    await expect(page.locator(".run-result")).toBeVisible();
    await page.getByRole("button",{name:"Open execution in Trace Explorer"}).click();
    await expect(page.getByLabel("Execution",{exact:true})).not.toHaveValue("");
    await expect(page.getByText(/Original execution · succeeded/)).toBeVisible();
    await expect(page.getByRole("heading",{name:"Execution timeline"})).toBeVisible();
    await expect(page.getByText(/Retained observations · [1-9]/)).toBeVisible();
    const observations = new Set<string>();
    for (;;) {
      for (const name of await page.locator("tbody tr td:nth-child(2)").allTextContents()) observations.add(name);
      const next = page.getByRole("button",{name:"Next observations"});
      if (!await next.count()) break;
      const first = await page.locator("tbody tr button").first().innerText();
      await next.click();
      await expect(page.locator("tbody tr button").first()).toBeVisible();
      await expect(page.locator("tbody tr button").first()).not.toHaveText(first);
    }
    for (const family of ["checkpoint","model-entry","model-settlement","invocation"]) expect(observations).toContain(family);
    if (kind === "lambda") {
      await page.getByRole("button",{name:"First observations"}).click();
      await expect(page.getByRole("heading",{name:"Execution timeline"})).toBeVisible();
      await page.locator("main").screenshot({path:info.outputPath("m4.09b-trace.png")});
    } else {
      await page.getByRole("button",{name:"Inspect execution result"}).click();
      await page.getByRole("button",{name:"Inspect citation"}).first().click();
      await expect(page.getByRole("region",{name:"Exact source"})).toContainText("chunk");
    }
  } finally { await navigate(page,"Executions"); await loadScenario(page,"healthy"); }
});
