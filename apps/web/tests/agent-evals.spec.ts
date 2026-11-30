import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, navigate } from "./management-journeys";
import { selectAgent, sendQuestion, knowledgeQuestion } from "./execution-journeys";

const root="/api/v1/workspaces/workspace-platform";
async function knowledgeRun(page:Page) {
  await selectAgent(page,"knowledge");
  const started=page.waitForResponse(r=>r.url().includes("/agent-executions") && r.request().method()==="POST" && r.status()===202);
  await sendQuestion(page,knowledgeQuestion);
  const id=(await (await started).json()).data.id as string;
  await expect.poll(async()=>{
    const response=await page.request.get(root+"/agent-executions");
    const row=apiContract.listAgentRuns.responses[200].parse(await response.json()).data.runs.find(r=>r.id===id);
    return row && ["succeeded","failed","cancelled"].includes(row.status);
  }).toBe(true);
  return id;
}
async function limitToolInvocations(page:Page) {
  const profileId="agent-knowledge-assistant";
  const response=await page.request.get(root+"/agents/"+profileId+"/configuration");
  const d=apiContract.getProfileConfiguration.responses[200].parse(await response.json()).data;
  const pinned=d.versions.find(v=>v.id===d.profile.currentVersionId)!.configuration!;
  const {id,version,agentProfileId,createdAt,createdBy,...composition}=pinned;
  const csrf=(await page.context().cookies()).find(c=>c.name==="agentcontext_csrf")!.value;
  const saved=await page.request.post(root+"/agent-profiles",{headers:{"x-csrf-token":csrf},data:{
    profileId,expectedRevision:d.revision,expectedVersionId:id,name:d.profile.name,description:d.profile.description,
    composition:{...composition,modelConfiguration:{...composition.modelConfiguration,maxOutputTokens:500},executionLimits:{...composition.executionLimits,maxToolInvocations:1}}}});
  expect(saved.status()).toBe(200);
}
test("authors and versions an independent golden case and evaluates its native executions",async({page},info)=>{
  test.skip(info.project.name!=="simulated","Uses native graph executions and real evaluation records.");
  await page.goto("/");await login(page,"daniel");await loadScenario(page,"knowledge-assistant");
  try {
    const baseline=await knowledgeRun(page);
    await limitToolInvocations(page);
    const candidate=await knowledgeRun(page);
    await navigate(page,"Agent Evals");await page.getByRole("button",{name:"Create dataset",exact:true}).click();
    const dialog=page.getByRole("dialog");
    await dialog.getByLabel("Dataset name").fill("Checkout ownership");
    await dialog.getByLabel("Case name").fill("Order processing");
    await dialog.getByLabel("Input-anchor execution").selectOption(candidate);
    await dialog.getByLabel("Golden answer origin").selectOption("reviewer-authored");
    await dialog.getByLabel("Golden answer",{exact:true}).fill("The Order Worker handles checkout order processing.");
    await dialog.getByLabel("Search pinned knowledge scopes").fill("checkout order processing");
    await dialog.getByRole("button",{name:"Search published sources"}).click();
    await dialog.getByRole("button",{name:"Select source"}).first().click();
    await expect(dialog.getByLabel("Expected sources")).toContainText("workspace-checkout");
    await dialog.getByRole("button",{name:"Add assertion"}).click();
    const quality=dialog.getByLabel("Assertion type").last(); await quality.selectOption("quality");
    await dialog.getByLabel("Include in harmonic mean").check();
    await dialog.screenshot({path:info.outputPath("m4.09b-dataset.png")});
    await dialog.getByRole("button",{name:"Save immutable version"}).click();
    const row=page.getByRole("row").filter({hasText:"Checkout ownership"}); await expect(row).toBeVisible();
    await row.getByRole("button",{name:"Create new version"}).click();
    await dialog.getByLabel("Description").fill("Second independent review");
    await dialog.getByRole("button",{name:"Save immutable version"}).click();
    await expect(dialog).toHaveCount(0);
    const versions=page.getByLabel("Immutable version");
    await versions.selectOption("2"); await expect(page.getByText("Second independent review",{exact:true})).toBeVisible();
    await versions.selectOption("1"); await expect(page.getByText("Second independent review",{exact:true})).toHaveCount(0);
    await page.getByRole("button",{name:"Evaluate execution",exact:true}).click();
    let dispatches=0;
    page.on("request",r=>{if(r.method()==="POST" && new URL(r.url()).pathname.endsWith("/agent-executions")) dispatches++;});
    for(const id of [baseline,candidate]){
      await page.getByLabel("Terminal execution").selectOption(id);
      await page.getByLabel("Evaluation dataset").selectOption({label:"Checkout ownership"});
      await page.getByLabel("Dataset version").selectOption("1");
      await page.getByLabel("Evaluation case").selectOption({label:"Order processing"});
      await page.getByRole("button",{name:"Evaluate recorded execution"}).click();
      await expect(page.getByRole("region",{name:"Agent evaluation result"})).toBeVisible();
    }
    expect(dispatches).toBe(0);
  } finally {
    if(await page.getByRole("dialog").isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page,"healthy");
  }
});
