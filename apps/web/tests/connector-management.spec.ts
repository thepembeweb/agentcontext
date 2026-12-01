import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { login, logout, loadScenario, navigate } from "./management-journeys";
import { grantCheckout, request, root } from "./trigger-journeys";
import { waitForAppReady } from "./readiness";

const button = (p: Page, name: string) => p.getByRole("button",{ name, exact: true });
async function shot(p: Page, id: string) {
  if (process.env.AGENTCONTEXT_CONNECTOR_EVIDENCE === "1") await p.locator("main").screenshot({ path: "../../docs/screenshots/m5.09-" + id + ".png" });
}
async function select(p: Page, id: string) { await p.getByRole("combobox",{name:"Workspace",exact:true}).selectOption(id); }
test("manages cross-connector groups, selects one exact source and reviews both migration outcomes", async ({page},info) => {
  await page.goto("/"); await waitForAppReady(page,info.project.name); await login(page,"olivia");
  try {
    const created = await request(page,"/api/v1/workspaces",{ name: "Group selection example", description: "", type: "knowledge", connectorAccessMode: "managed" });
    const ws = apiContract.createWorkspace.responses[201].parse(created.body).data.id;
    const base = "/api/v1/workspaces/" + ws;
    for (const provider of ["github","confluence"] as const) {
      const create = apiContract.createOrganisationConnector;
      const c = create.responses[201].parse((await request(page,create.path,{provider, name: "Reviewed " + provider, configuration: {accountLabel: "Simulated"}})).body).data;
      const r = c.resources.find(r => r.kind === "repository" || r.kind === "page-tree")!;
      const path = apiContract.saveOrganisationConnectorShare.path.replace(":connectorId",c.id);
      expect((await request(page,path,{ workspaceId:ws, resourceIds:[r.id], status:"active", expectedRevision:null },true,"PUT")).status).toBe(200);
    }
    await select(page,ws); await navigate(page,"Knowledge Sources");
    await button(page,"Resource Groups").click(); await button(page,"New Resource Group").click();
    await page.getByLabel("Group name",{exact:true}).fill("Release evidence");
    await page.getByLabel("Group description").fill("Checkout code and architecture");
    const eligible = page.getByRole("group",{name:"Eligible resources"});
    await eligible.getByRole("checkbox",{name:/repository/}).check();
    await eligible.getByRole("checkbox",{name:/page-tree/}).check(); await shot(page,"group-creation");
    await button(page,"Save group").click();
    await expect(button(page,"Release evidence")).toBeVisible(); await shot(page,"group-library");
    await button(page,"Release evidence").click(); await expect(page.getByText("Revision 1 · active")).toBeVisible(); await shot(page,"cross-connector");
    await page.getByText("Choose from a Resource Group",{exact:true}).click();
    await page.getByRole("combobox",{name:"Resource Group",exact:true}).selectOption({label:"Release evidence"});
    await page.getByRole("listitem").filter({hasText:"Reviewed github · repository"}).getByRole("button",{name:"Use this resource"}).click();
    await page.getByLabel("Source name").fill("Checkout repository");
    await button(page,"Create source").click(); await expect(page.getByRole("heading",{name:"Edit source: Checkout repository"})).toBeVisible();
    await navigate(page,"Workspace settings"); await expect(button(page,"Review connector mode migration")).toBeVisible(); await shot(page,"workspace-settings"); await button(page,"Review connector mode migration").click();
    await page.getByLabel("Group members after migration").selectOption("map");
    await button(page,"Assess migration to independent").click();
    await expect(page.getByText("managed → independent · ready")).toBeVisible(); await shot(page,"migration-assessment");
    const mappings = page.getByRole("article").filter({has:page.getByRole("heading",{name:"Reviewed resource mappings"})});
    await expect(mappings).toBeVisible(); if (process.env.AGENTCONTEXT_CONNECTOR_EVIDENCE === "1") await mappings.screenshot({path:"../../docs/screenshots/m5.09-resource-mapping.png"});
    const lib = apiContract.resourceLibrary.responses[200].parse((await request(page,base + "/resource-groups")).body).data;
    const group = lib.groups[0]!;
    expect((await request(page,base + "/resource-groups",{operation:"edit",generation:lib.generation,groupId:group.id,expectedRevision:group.revision,
      name:group.name,description:"Updated review",add:[],remove:[],discardUnavailable:false})).status).toBe(200);
    await expect(page.getByText("Configuration or authority changed. Assess again.")).toBeVisible(); await shot(page,"stale-review");
    await button(page,"Start a new assessment").click(); await button(page,"Assess migration to independent").click();
    await button(page,"Confirm reviewed migration").click(); await expect(page.getByText(/Migration completed · audit/)).toBeVisible();
    await shot(page,"migration-completed");
    expect((await request(page,base + "/members",{ email:"alex@example.test",role:"viewer" })).status).toBe(201);
    await logout(page); await login(page,"alex"); await select(page,ws); await navigate(page,"Knowledge Sources"); await button(page,"Resource Groups").click();
    await button(page,"Release evidence").click(); await expect(page.getByText("Revision 3 · active")).toBeVisible();
    const filtered = apiContract.resourceLibrary.responses[200].parse((await request(page,base + "/resource-groups")).body).data;
    expect(filtered.groups[0]!.members).toHaveLength(0); expect(filtered.choices).toHaveLength(0); await shot(page,"restricted-group");
  } finally { await loadScenario(page,"healthy"); }
});
test("reviews the checkout collision and selects a single Managed function after the round trip", async ({page},info) => {
  await page.goto("/"); await waitForAppReady(page,info.project.name); await login(page,"daniel");
  await loadScenario(page,"lambda-investigation");
  try {
    expect((await request(page,root + "/members",{email:"olivia@example.test",role:"owner"})).status).toBe(201);
    await logout(page); await login(page,"maya");
    expect((await request(page,"/api/v1/workspaces/workspace-checkout/members",{email:"olivia@example.test",role:"editor"})).status).toBe(201);
    await logout(page); await login(page,"olivia"); await select(page,"workspace-platform");
    const path = root + "/resource-groups";
    const library = async () => apiContract.resourceLibrary.responses[200].parse((await request(page,path)).body).data;
    const original = await library();
    const managed = original.choices.find(row => row.member.providerResourceId.endsWith(":checkout"))!.member;
    const name = "Checkout round trip", generation = original.generation;
    expect((await request(page,path,{operation:"create",generation,name,description:"",members:[managed]})).status).toBe(200);
    await navigate(page,"Workspace settings"); await button(page,"Review connector mode migration").click();
    await button(page,"Assess migration to independent").click();
    await button(page,"Confirm reviewed migration").click(); await expect(page.getByText(/Migration completed · audit/)).toBeVisible();
    const independent = await library(), group = independent.groups[0]!;
    expect(group).toMatchObject({revision:1,members:[]});
    const local = independent.choices.find(row => row.member.providerResourceId === managed.providerResourceId)!.member;
    expect(local.connectorId).not.toBe(managed.connectorId);
    expect((await request(page,path,{operation:"edit",generation,name,description:"",groupId:group.id,expectedRevision:1,
      add:[local],remove:[],discardUnavailable:false})).status).toBe(200);
    await button(page,"Start a new assessment").click(); await page.getByLabel("Group members after migration").selectOption("map");
    await button(page,"Assess migration to managed").click();
    const review = page.getByRole("list",{name:"Affected Resource Groups"});
    await expect(review).toContainText("Checkout round trip · 1 eligible · 1 overlapping reference will merge");
    const destinations = review.getByRole("list",{name:"Group mapping destinations"}).getByRole("listitem");
    await expect(destinations).toHaveCount(1); await expect(destinations).toContainText(managed.connectorId);
    await expect(destinations).toContainText(managed.providerResourceId);
    await button(page,"Confirm reviewed migration").click(); await expect(page.getByText(/Migration completed · audit/)).toBeVisible();
    const result = (await library()).groups[0]!;
    expect(result.revision).toBe(3);
    expect(result.members.map(row => row.member)).toEqual([managed]);
    await navigate(page,"Agent Builder"); await button(page,"Choose Lambda Insights v1").click();
    await page.getByLabel("Profile name").fill("Round trip selection");
    await button(page,"Continue").click(); await button(page,"Continue").click();
    await page.getByLabel("Eligible AWS connector").selectOption(managed.connectorId);
    const picker = page.locator("details").filter({hasText:"Choose from a Resource Group"});
    await picker.locator("summary").click(); await picker.getByRole("combobox").selectOption({label:name});
    await expect(picker.getByRole("listitem")).toHaveCount(1);
    await picker.getByRole("button",{name:"Use these functions"}).click();
    await expect(page.getByRole("checkbox",{name:/checkout · eu-west-1/})).toBeChecked();
  } finally { await loadScenario(page,"healthy"); }
});
test("recovers a committed migration after a lost acknowledgement and shows the paused job", async ({page},info) => {
  await page.goto("/"); await waitForAppReady(page,info.project.name); await login(page,"daniel");
  await loadScenario(page,"lambda-investigation");
  try {
    expect((await request(page,root + "/members",{email:"olivia@example.test",role:"owner"})).status).toBe(201);
    await logout(page); await login(page,"maya");
    expect((await request(page,"/api/v1/workspaces/workspace-checkout/members",{email:"olivia@example.test",role:"editor"})).status).toBe(201);
    await logout(page); await login(page,"olivia"); await select(page,"workspace-platform");
    const access = await grantCheckout(page,"user-olivia");
    const generation = apiContract.resourceLibrary.responses[200].parse((await request(page,root + "/resource-groups")).body).data.generation;
    const created = await request(page,root + "/triggers",{generation,input:{agentProfileId:"agent-lambda-investigator",agentProfileVersionId:"agent-lambda-investigator-v2",
      selectionRevision:0,consentIds:access.grants.map(g => g.id),investigation:{question:"What is the configuration of checkout?"},schedule:{kind:"webhook"}}});
    expect(created.status).toBe(201);
    const trigger = apiContract.createTrigger.responses[201].parse(created.body).data;
    expect((await request(page,root + "/triggers/" + trigger.id + "/lifecycle",{action:"pause",generation,expectedRevision:trigger.revision})).status).toBe(200);
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers();
      window.protectedReads.arm("migrationDecision","receipt");
    });
    await navigate(page,"Workspace settings"); await button(page,"Review connector mode migration").click();
    await button(page,"Assess migration to independent").click(); await button(page,"Confirm reviewed migration").click();
    await page.evaluate(() => window.protectedReads.whenEntered("receipt"));
    await select(page,"workspace-checkout"); await page.evaluate(() => window.protectedReads.release("receipt","network"));
    await expect(page.getByText(/Migration completed · audit/)).toHaveCount(0);
    await select(page,"workspace-platform");
    await expect(page.getByText(/Migration completed · audit/)).toBeVisible();
    await expect(page.getByText(/Paused jobs require fresh configuration/)).toBeVisible(); await shot(page,"explicit-resumption");
  } finally { await loadScenario(page,"healthy"); }
});
test("fences held library, update, assessment and outcome responses across workspace and group changes", async ({page},info) => {
  await page.goto("/"); await waitForAppReady(page,info.project.name); await login(page,"olivia");
  try {
    const {data:ws} = apiContract.createWorkspace.responses[201].parse((await request(page,"/api/v1/workspaces",
      {name:"Isolated library",description:"",type:"knowledge",connectorAccessMode:"managed"})).body);
    const other = apiContract.createWorkspace.responses[201].parse((await request(page,"/api/v1/workspaces",
      {name:"Second library",description:"",type:"knowledge",connectorAccessMode:"managed"})).body).data;
    const path = "/api/v1/workspaces/" + ws.id + "/resource-groups";
    const {generation} = apiContract.resourceLibrary.responses[200].parse((await request(page,path)).body).data;
    for (const name of ["Restricted notes","Other group"]) expect((await request(page,path,{generation,operation:"create",name,description:"",members:[]})).status).toBe(200);
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers();
    });
    const arm = (op: "groupLibrary" | "groupUpdate" | "migrationReview" | "migrationOutcome") =>
      page.evaluate(op => window.protectedReads.arm(op,op),op);
    const entered = (op: string) => page.evaluate(op => window.protectedReads.whenEntered(op),op);
    const release = (op: string) => page.evaluate(op => window.protectedReads.release(op,"success"),op);
    await select(page,ws.id); await navigate(page,"Knowledge Sources"); await arm("groupLibrary"); await button(page,"Resource Groups").click();
    await entered("groupLibrary"); await select(page,other.id); await release("groupLibrary");
    await expect(button(page,"Restricted notes")).toHaveCount(0);
    await select(page,ws.id); await navigate(page,"Knowledge Sources"); await button(page,"Resource Groups").click();
    await button(page,"Restricted notes").click(); await page.getByLabel("Group description").fill("Reviewed description");
    await arm("groupUpdate"); await button(page,"Save group").click(); await entered("groupUpdate");
    await button(page,"Other group").click(); await release("groupUpdate");
    await expect(page.getByRole("heading",{name:"Other group",exact:true})).toBeVisible();
    await navigate(page,"Workspace settings"); await button(page,"Review connector mode migration").click();
    await arm("migrationReview"); await button(page,"Assess migration to independent").click(); await entered("migrationReview");
    await select(page,other.id); await release("migrationReview"); await expect(button(page,"Confirm reviewed migration")).toHaveCount(0);
    await select(page,ws.id); await button(page,"Review connector mode migration").click();
    await arm("migrationOutcome"); await button(page,"Assess migration to independent").click(); await entered("migrationOutcome");
    await logout(page); await release("migrationOutcome"); await login(page,"alex");
    await expect(button(page,"Confirm reviewed migration")).toHaveCount(0);
    await expect(button(page,"Restricted notes")).toHaveCount(0);
  } finally { await loadScenario(page,"healthy"); }
});
test("expands a reviewed group into exact Lambda template inputs", async ({page},info) => {
  await page.goto("/"); await waitForAppReady(page,info.project.name); await login(page,"daniel");
  await loadScenario(page,"lambda-investigation");
  try {
    const lib = apiContract.resourceLibrary.responses[200].parse((await request(page,root + "/resource-groups")).body).data;
    const checkout = lib.choices.find(r => r.member.providerResourceId.endsWith(":checkout"))!;
    const create = {operation:"create",generation:lib.generation,name:"Checkout functions",description:"",members:[checkout.member]};
    expect((await request(page,root + "/resource-groups",create,false)).status).toBe(403);
    expect((await request(page,root + "/resource-groups",create)).status).toBe(200);
    await navigate(page,"Agent Builder"); await button(page,"Choose Lambda Insights v1").click(); await page.getByLabel("Profile name").fill("Grouped Lambda");
    await button(page,"Continue").click(); await button(page,"Continue").click(); await page.getByLabel("Eligible AWS connector").selectOption(checkout.member.connectorId);
    await page.getByText("Choose from a Resource Group",{exact:true}).click(); await page.getByRole("combobox",{name:"Resource Group",exact:true}).selectOption({label:"Checkout functions"});
    await shot(page,"builder-selection"); await button(page,"Use these functions").click(); await expect(page.getByRole("checkbox",{name:/checkout · eu-west-1/})).toBeChecked();
    await button(page,"Continue").click(); await button(page,"Validate configuration").click();
    const createButton = button(page,"Create agent"); await expect(createButton).toBeEnabled();
    const saved = page.waitForResponse(r => r.url().endsWith("/agent-profiles") && r.request().method() === "POST");
    await createButton.click(); const published = await saved;
    expect(published.request().postDataJSON().fromTemplate.inputs.resourceIds).toEqual([checkout.member.providerResourceId]);
    await navigate(page,"Workspace settings"); await button(page,"Review connector mode migration").click(); await button(page,"Assess migration to independent").click();
    await expect(page.getByText("A dependency requires additional management authority.")).toBeVisible(); await shot(page,"migration-blockers");
  } finally { await loadScenario(page,"healthy"); }
});
