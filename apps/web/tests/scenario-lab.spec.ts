import { expect,test,type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { login,logout,navigate } from "./management-journeys";
import { request } from "./trigger-journeys";

const lab = (page:Page) => navigate(page,"Demo environment");
async function capture(page:Page, name:string) {
  if (process.env.AGENTCONTEXT_LAB_EVIDENCE !== "1") return;
  const path = "../../docs/screenshots/m5.10-" + name + ".png";
  if (name === "reset-confirmation") await page.getByRole("dialog").screenshot({path});
  else await page.screenshot({path,fullPage:true});
}
async function replace(page:Page,id?:string) {
  if (id) await page.getByRole("combobox",{name:"Scenario",exact:true}).selectOption(id);
  if (id) page.once("dialog",d=>void d.accept());
  await page.getByRole("button",{name:id?"Load scenario":"Reset demo",exact:true}).click();
  if (!id) { await capture(page,"reset-confirmation"); await page.getByRole("button",{name:"Confirm reset",exact:true}).click(); }
  await expect(page.getByRole("heading",{name:"Welcome back"})).toBeVisible();
  await login(page,"olivia"); await lab(page);
}
async function snapshot(page:Page) {
  return apiContract.listDemoScenarios.responses[200].parse((await request(page,apiContract.listDemoScenarios.path)).body).data;
}
test("controls the shared clock and faults and replaces the signed-in generation",async({page},info)=>{
  await page.goto("/"); await login(page,"olivia"); await lab(page);
  await expect(page.getByRole("heading",{name:"Scenario library"})).toBeVisible();
  await capture(page,"library-"+info.project.name);
  try {
    await replace(page,"retrieval-regression");
    const before = await snapshot(page);
    await expect(page.locator("time")).toHaveText("2026-01-15T12:00:00.000Z");
    await capture(page,"loaded");
    await page.getByRole("button",{name:"Advance 5 minutes",exact:true}).click();
    await expect(page.locator("time")).toHaveText("2026-01-15T12:05:00.000Z");
    const advanced = await snapshot(page);
    await expect(page.getByRole("status").filter({hasText:"Acknowledged advance 300000 ms"}))
      .toHaveText(`Acknowledged advance 300000 ms · Generation ${advanced.generation} · Revision ${advanced.revision}`);
    await capture(page,"clock");
    await page.getByLabel("Provider fault").selectOption("model-refusal");
    await page.getByLabel("Matching attempts").selectOption("2");
    await page.getByRole("button",{name:"Activate fault",exact:true}).click();
    await expect(page.getByText("model-refusal · 2 remaining")).toBeVisible();
    await capture(page,"faults");
    await page.getByRole("button",{name:"Clear model-refusal",exact:true}).click();
    await expect(page.getByText("model-refusal · 2 remaining")).toHaveCount(0);
    await capture(page,"reset-controls");
    await replace(page);
    const after = await snapshot(page);
    expect(after.generation).toBe(before.generation+1);
    expect(after.now).toBe(before.now);
    expect(after.activeFaults).toEqual(before.activeFaults);
    await capture(page,"replacement");
    await logout(page); await login(page,"taylor"); await lab(page);
    await expect(page.getByText(/Only organisation owners/)).toBeVisible();
    await capture(page,"restricted");
    expect((await request(page,apiContract.listDemoScenarios.path)).status).toBe(403);
    expect((await request(page,apiContract.changeScenarioLab.path,{operation:"advance",expectedGeneration:after.generation,expectedRevision:after.revision,milliseconds:1})).status).toBe(403);
    await logout(page); await login(page,"olivia"); await lab(page);
  } finally {
    if (await page.getByRole("heading",{name:"Scenario library"}).isVisible()) await replace(page,"healthy");
  }
});

test("advances a native Scout through an outage and a fresh authorised observation",async({page},info)=>{
  test.skip(info.project.name!=="simulated","Native Lambda monitoring uses the compiled graph.");
  await page.goto("/"); await login(page,"olivia"); await lab(page);
  await replace(page,"scout-anomaly");
  try {
    await page.getByLabel("Provider fault").selectOption("metrics-unavailable");
    await page.getByLabel("Matching attempts").selectOption("persistent");
    await page.getByRole("button",{name:"Activate fault",exact:true}).click();
    await expect(page.getByRole("button",{name:"Clear metrics-unavailable",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Advance 15 minutes",exact:true}).click();
    await expect(page.locator("time")).toContainText("13:15:00");
    await logout(page); await login(page,"daniel"); await navigate(page,"Scouts");
    await page.getByLabel("Monitoring schedule",{exact:true}).selectOption({index:1});
    await expect(page.getByText(/Latest attempt · failed/i)).toBeVisible();
    await capture(page,"failed-scout");
    await logout(page); await login(page,"olivia"); await lab(page);
    await page.getByRole("button",{name:"Clear metrics-unavailable",exact:true}).click();
    await expect(page.getByText("No active faults.")).toBeVisible();
    await capture(page,"fault-cleared");
    await page.getByRole("button",{name:"Advance 15 minutes",exact:true}).click();
    await expect(page.locator("time")).toContainText("13:30:00");
    await logout(page); await login(page,"daniel"); await navigate(page,"Scouts");
    await page.getByLabel("Monitoring schedule",{exact:true}).selectOption({index:1});
    await expect(page.getByRole("heading",{name:"Open episode"})).toBeVisible();
    await capture(page,"scout-observation");
    await page.getByRole("button",{name:"Inspect execution"}).first().click();
    await expect(page.getByRole("heading",{name:"Lambda measurement evidence"})).toBeVisible();
    await capture(page,"execution-evidence");
  } finally {
    await logout(page); await login(page,"olivia"); await lab(page); await replace(page,"healthy");
  }
});

test("a delayed fault acknowledgement cannot restore a cleared rule",async({page})=>{
  await page.goto("/"); await login(page,"olivia"); await lab(page);
  await page.evaluate(async()=>{
    const path="/tests/protected-read-fixture.ts";
    const mod:typeof import("./protected-read-fixture")=await import(path);
    window.protectedReads=mod.installProtectedReadBarriers();
    window.protectedReads.arm("labChange","activation");
  });
  await page.getByLabel("Provider fault").selectOption("model-refusal");
  await page.getByRole("button",{name:"Activate fault",exact:true}).click();
  await page.evaluate(()=>window.protectedReads.whenEntered("activation"));
  const state = await snapshot(page);
  expect(state.activeFaults).toContainEqual({id:"model-refusal",remaining:1});
  const cleared = await request(page,apiContract.changeScenarioLab.path,{operation:"clear",id:"model-refusal",
    expectedGeneration:state.generation,expectedRevision:state.revision});
  expect(cleared.status).toBe(200);
  await page.evaluate(()=>window.protectedReads.release("activation","success"));
  await expect(page.getByRole("button",{name:"Activate fault",exact:true})).toBeEnabled();
  await expect(page.getByRole("button",{name:"Clear model-refusal",exact:true})).toHaveCount(0);
  await expect(page.getByText(/Acknowledged activate model-refusal/)).toHaveCount(0);
});
