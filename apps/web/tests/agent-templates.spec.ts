import { expect, test, type Page } from "@playwright/test";
import { login, logout, navigate, loadScenario } from "./management-journeys";
import { waitForAppReady } from "./readiness";
import type {} from "./protected-read-fixture";

test.beforeEach(async ({page},info) => {
  await page.goto("/");
  await waitForAppReady(page,info.project.name);
  await login(page,"daniel");
  await loadScenario(page,"knowledge-assistant");
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const module: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = module.installProtectedReadBarriers();
  });
});
test.afterEach(async ({page}) => {
  if (await page.getByLabel("Email").isVisible()) await login(page,"daniel");
  await loadScenario(page,"healthy");
});
const entered = (p: Page) => expect.poll(()=>p.evaluate(()=>window.protectedReads.state("held").entered)).toBe(true);
async function release(p: Page) {
  await p.evaluate(()=>window.protectedReads.release("held","success"));
  await expect.poll(()=>p.evaluate(()=>window.protectedReads.state("held"))).toEqual({entered:true,completed:true,aborted:true});
}
async function fillKnowledge(p: Page) {
  await p.getByRole("button",{name:"Configure Knowledge Assistant",exact:true}).click();
  await p.getByLabel("Profile name").fill("Checkout evidence assistant");
  await p.getByRole("group",{name:"Knowledge bindings"}).getByRole("checkbox",{name:/collection$/}).first().check();
}
test("resolves the template into an immutable Knowledge Assistant and records the source",async ({page},info)=>{
  await navigate(page,"Agent Catalog");
  await expect(page.getByRole("button",{name:"Inspect Lambda Scout v1"})).toBeVisible();
  if (process.env.AGENTCONTEXT_TEMPLATE_EVIDENCE === "1") await page.locator("main").screenshot({path:"../../docs/screenshots/m5.06-library.png"});
  await page.getByRole("button",{name:"Inspect Knowledge Assistant v1"}).click();
  await expect(page.getByText("graph-knowledge@2",{exact:true})).toBeVisible();
  await expect(page.getByText("answer-published-knowledge@1",{exact:true})).toBeVisible();
  await fillKnowledge(page);
  await page.getByRole("button",{name:"Review configuration"}).click();
  const review = page.locator("article").filter({has:page.getByRole("heading",{name:"Configuration review"})});
  await expect(review).toContainText("Source template · knowledge-assistant@1");
  await expect(review).toContainText("Eligible");
  await review.screenshot({path:process.env.AGENTCONTEXT_TEMPLATE_EVIDENCE === "1" ? "../../docs/screenshots/m5.06-validation.png" : info.outputPath("template-review.png")});
  await review.getByRole("button",{name:"Save profile version"}).click();
  await expect(page.getByRole("heading",{name:"Checkout evidence assistant"})).toBeVisible();
  await page.getByText("Version 1 · Current").click();
  await expect(page.getByText("Source template · knowledge-assistant@1")).toBeVisible();
});
test("fences held catalog and detail across workspace and template selection",async ({page})=>{
  await page.evaluate(()=>window.protectedReads.arm("templates","held"));
  await navigate(page,"Agent Catalog");
  await entered(page);
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-cloud");
  await release(page);
  await expect(page.getByText(/Choose a versioned agent type for Cloud Operations Agents/)).toBeVisible();
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-platform");
  await page.evaluate(()=>window.protectedReads.arm("templateVersion","detail"));
  await page.getByRole("button",{name:"Inspect Knowledge Assistant v1"}).click();
  await expect.poll(()=>page.evaluate(()=>window.protectedReads.state("detail").entered)).toBe(true);
  await page.getByRole("button",{name:"Back to templates"}).click();
  await page.getByRole("button",{name:"Inspect Lambda Scout v1"}).click();
  await page.evaluate(()=>window.protectedReads.release("detail","success"));
  await expect(page.getByRole("heading",{name:"Lambda Scout v1"})).toBeVisible();
  await expect(page.getByText("graph-knowledge@2",{exact:true})).toHaveCount(0);
});
test("withholds held V1 details when the selected version is unavailable", async ({page}) => {
  await page.evaluate(() => {
    window.protectedReads.showUnavailableTemplateVersion("knowledge-assistant",2);
    window.protectedReads.arm("templateVersion","held");
  });
  await navigate(page,"Agent Catalog");
  await page.getByRole("button",{name:"Inspect Knowledge Assistant v1"}).click();
  await entered(page);
  await page.getByRole("button",{name:"Back to templates"}).click();
  await page.getByRole("button",{name:"Inspect Knowledge Assistant v2"}).click();
  await release(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("graph-knowledge@2",{exact:true})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Configure Knowledge Assistant"})).toHaveCount(0);
});
test("discards a held validated composition after a new session and simulation generation",async ({page})=>{
  await navigate(page,"Agent Catalog");
  await fillKnowledge(page);
  await page.evaluate(()=>window.protectedReads.arm("templateReview","held"));
  await page.getByRole("button",{name:"Review configuration"}).click();
  await entered(page);
  await logout(page);
  await login(page,"daniel");
  await loadScenario(page,"lambda-investigation");
  await navigate(page,"Agent Catalog");
  await page.getByRole("button",{name:"Inspect Lambda Insights v1"}).click();
  await release(page);
  await expect(page.getByRole("heading",{name:"Lambda Insights v1"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Save profile version"})).toHaveCount(0);
});
