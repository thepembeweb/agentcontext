import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { login, logout, navigate, loadScenario } from "./management-journeys";
import { durationQuestion, knowledgeQuestion } from "./execution-journeys";
import { root, request, governance } from "./trigger-journeys";
import type {} from "./protected-read-fixture";

const click = (p: Page, name: string) => p.getByRole("button",{name,exact:true}).click();
const create = (p: Page) => p.getByRole("button",{name:"Create agent",exact:true});
async function shot(p: Page, name: string) {
  if (process.env.AGENTCONTEXT_BUILDER_EVIDENCE === "1")
    await p.locator("main").screenshot({path:"../../docs/screenshots/m5.07-" + name + ".png"});
}
async function start(p: Page, lambda = false) {
  await p.goto("/"); await login(p,"daniel");
  await loadScenario(p,lambda ? "lambda-investigation" : "knowledge-assistant");
  await p.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const mod: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = mod.installProtectedReadBarriers();
  });
  await navigate(p,"Agent Builder");
}
async function configure(p: Page, lambda = false) {
  const name = lambda ? "Lambda Insights" : "Knowledge Assistant";
  await expect(p.getByRole("button",{name:"Choose " + name + " v1"})).toBeVisible();
  if (lambda) await shot(p,"templates");
  await click(p,"Choose " + name + " v1");
  await expect(p.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  await p.getByLabel("Profile name").fill("Guided checkout " + name);
  await click(p,"Continue");
  if (lambda) {
    await p.getByLabel("Inspect recent Lambda logs",{exact:true}).check();
    await shot(p,"capabilities");
  }
  await click(p,"Continue");
  await expect(p.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  if (lambda) {
    await p.getByLabel("Eligible AWS connector").selectOption({label:"Synthetic checkout AWS"});
    await p.getByRole("checkbox",{name:/checkout · eu-west-1/}).check();
    await shot(p,"resources");
  } else {
    await shot(p,"required-scope");
    await p.getByRole("checkbox",{name:/collection$/}).first().check();
  }
  await click(p,"Continue");
}
const agents = async (p: Page) => apiContract.listAgents.responses[200].parse((await request(p,root + "/agents")).body).data;
const runs = async (p: Page) => apiContract.listAgentRuns.responses[200].parse((await request(p,root + "/agent-executions")).body).data.runs;
const detail = async (p: Page,id: string) => apiContract.getProfileConfiguration.responses[200].parse((await request(p,root + "/agents/" + id + "/configuration")).body).data;
// Current-read guards can reject a click before it enters the API client during a polling refresh.
async function enterRequest(p: Page, operation: "templateReview" | "publication", activate: () => Promise<void>) {
  const calls = () => p.evaluate(op => window.protectedReads.calls[op], operation);
  const before = await calls();
  await expect.poll(async () => {
    if (await calls() === before) await activate();
    return (await calls()) - before;
  }).toBe(1);
}

async function validate(p: Page) {
  await enterRequest(p,"templateReview",() => click(p,"Validate configuration"));
  await expect(create(p)).toBeEnabled();
}
test.afterEach(async ({page}) => {
  if (await page.getByLabel("Email").isVisible()) await login(page,"daniel");
  await loadScenario(page,"healthy");
});

for (const lambda of [true,false]) test("creates and tests a scoped " + (lambda ? "Lambda investigator" : "Knowledge Assistant"),async ({page},info) => {
  await start(page,lambda);
  const before = await agents(page);
  await configure(page,lambda);
  const checked = page.waitForResponse(r => r.url().endsWith("/agent-templates/validate") && r.request().method() === "POST");
  await validate(page);
  const validation = await checked;
  const original = apiContract.validateAgentTemplate.body.parse(validation.request().postDataJSON());
  const resolved = apiContract.validateAgentTemplate.responses[200].parse(await validation.json()).data;
  expect(original.optionalTools).toEqual(lambda ? [{id:"lambda-logs",version:1}] : []);
  expect(original.inputs).not.toHaveProperty("composition");
  expect(resolved.profile?.composition.modelConfiguration.maxOutputTokens).toBe(original.inputs.maxOutputTokens);
  if (lambda) await shot(page,"validated");
  const published = page.waitForResponse(r => r.url().endsWith("/agent-profiles") && r.request().method() === "POST");
  await create(page).click();
  const publication = await published;
  expect(publication.request().postDataJSON()).toEqual({fromTemplate:original,profileId:null,expectedVersionId:null,expectedRevision:0});
  const saved = apiContract.publishAgentProfile.responses[200].parse(await publication.json()).data;
  const history = await detail(page,saved.id);
  expect(history.versions).toHaveLength(1);
  expect(history.versions[0]).toMatchObject({id:saved.currentVersionId,version:1,sourceTemplate:original.template,configuration:resolved.profile!.composition});
  expect((await agents(page)).filter(a => !before.some(b => b.id === a.id)).map(a => a.id)).toEqual([saved.id]);
  expect((await runs(page)).filter(r => r.agentProfileId === saved.id)).toEqual([]);
  await expect(page.getByText("Ready to test",{exact:true})).toBeVisible();
  if (lambda) await shot(page,"created");
  await click(page,"Test agent");
  if (lambda) {
    await page.getByText("Investigation scope and UTC windows").click();
    const targets = page.getByRole("combobox",{name:"Function",exact:true}).locator("option");
    await expect(targets).toHaveCount(2);
    await page.getByRole("combobox",{name:"Function",exact:true}).selectOption({index:1});
    expect(original.inputs.resourceIds).toHaveLength(1);
  }
  await page.getByLabel("Question",{exact:true}).fill(lambda ? durationQuestion : knowledgeQuestion);
  const admitted = page.waitForResponse(r => r.url().endsWith("/agent-executions") && r.request().method() === "POST");
  await click(page,"Run test");
  const admission = await admitted;
  expect(admission.request().postDataJSON()).toMatchObject({agentProfileId:saved.id,expectedProfileVersionId:saved.currentVersionId});
  const run = apiContract.startAgentRun.responses[202].parse(await admission.json()).data;
  expect(run.profileVersion).toBe(1);
  const result = page.locator(".run-result");
  await expect(result).toContainText(info.project.name === "mock" ? "Browser replay" : "Simulated graph");
  expect((await runs(page)).filter(r => r.agentProfileId === saved.id)).toMatchObject([{id:run.id,status:"succeeded"}]);
  if (info.project.name === "simulated") {
    if (lambda) {
      await expect(result.locator("figure").first()).toContainText("Milliseconds");
      const report = apiContract.getInvestigationResult.responses[200].parse((await request(page,root + "/investigations/" + run.id + "/result")).body).data;
      expect(report.evidence.some(e => e.tool.id === "lambda-metrics")).toBe(true);
      expect(report.resources.map(r => r.resourceId)).toEqual(original.inputs.resourceIds);
      expect(report.evidence.every(e => !e.resource || original.inputs.resourceIds!.includes(e.resource.resourceId))).toBe(true);
    } else {
      await result.getByRole("button",{name:"Inspect citation"}).first().click();
      await expect(result.getByRole("region",{name:"Exact citation"})).toContainText("Revision");
      const answer = apiContract.getKnowledgeAnswer.responses[200].parse((await request(page,root + "/knowledge-questions/" + run.id + "/result")).body).data;
      expect(answer.evidence.length).toBeGreaterThan(0);
      expect(answer.evidence.every(e => original.inputs.knowledgeScopes?.some(s => s.type === "collection" && s.collectionId === e.citation.collectionId))).toBe(true);
    }
    await shot(page,lambda ? "lambda-result" : "knowledge-result");
    if (!lambda) {
      await page.getByLabel("Question",{exact:true}).fill("Why was Aerospike selected?");
      await click(page,"Run test");
      await expect(result).toContainText("The available published evidence did not establish the requested facts.");
    }
  }
  await click(page,"Open agent");
  await page.getByText("Version 1 · Current").click();
  await expect(page.getByText("Source template · " + original.template.id + "@1")).toBeVisible();
});

test("invalidates a held validation and reconciles one ambiguous creation",async ({page}) => {
  await start(page); await configure(page);
  await page.evaluate(() => window.protectedReads.arm("templateReview","old"));
  await click(page,"Validate configuration");
  await page.evaluate(() => window.protectedReads.whenEntered("old"));
  await click(page,"Back"); await click(page,"Back"); await click(page,"Back");
  await page.getByLabel("Profile name").fill("Revised assistant");
  await page.evaluate(() => window.protectedReads.release("old","success"));
  await click(page,"Continue"); await click(page,"Continue"); await click(page,"Continue");
  await expect(create(page)).toBeDisabled(); await validate(page);
  const before = await agents(page);
  await page.evaluate(() => window.protectedReads.arm("publication","lost"));
  await enterRequest(page,"publication",() => create(page).evaluate(el => {
    if (!(el instanceof HTMLButtonElement)) throw new Error("Expected Create button");
    el.click(); el.click();
  }));
  await page.evaluate(() => window.protectedReads.whenEntered("lost"));
  await expect(create(page)).toBeDisabled();
  await page.evaluate(() => window.protectedReads.release("lost","network"));
  await expect(page.getByRole("heading",{name:"Creation unconfirmed"})).toBeVisible();
  await shot(page,"recovery");
  await expect(create(page)).toHaveCount(0);
  await click(page,"Inspect workspace agents");
  const fresh = (await agents(page)).filter(a => !before.some(b => b.id === a.id));
  expect(fresh).toHaveLength(1);
  expect((await detail(page,fresh[0]!.id)).versions).toHaveLength(1);
  expect(await page.evaluate(() => window.protectedReads.calls.publication)).toBe(1);
  await navigate(page,"Agent Builder");
  await expect(page.getByRole("heading",{name:"Creation unconfirmed"})).toBeVisible();
  await expect(create(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.protectedReads.calls.publication)).toBe(1);
  await click(page,"I have reconciled this attempt. Start a new creation");
  await configure(page); await validate(page); await create(page).click();
  await expect(page.getByRole("heading",{name:"Agent created"})).toBeVisible();
  const added = (await agents(page)).filter(a => !before.some(b => b.id === a.id));
  expect(added).toHaveLength(2);
  for (const profile of added) expect((await detail(page,profile.id)).versions).toHaveLength(1);
  expect(await page.evaluate(() => window.protectedReads.calls.publication)).toBe(2);
  await navigate(page,"Agents"); await navigate(page,"Agent Builder");
  await expect(page.getByRole("heading",{name:"Create an agent"})).toBeVisible();
});

test("keeps a pending publication in its workspace and fences the late acknowledgement",async ({page}) => {
  await start(page); await configure(page); await validate(page);
  await page.evaluate(() => window.protectedReads.arm("publication","late"));
  await create(page).click();
  await page.evaluate(() => window.protectedReads.whenEntered("late"));
  await navigate(page,"Agents"); await navigate(page,"Agent Builder");
  await expect(page.getByRole("heading",{name:"Creation unconfirmed"})).toBeVisible();
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-cloud");
  await page.evaluate(() => window.protectedReads.release("late","success"));
  await expect(page.getByRole("heading",{name:"Create an agent"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Test agent"})).toHaveCount(0);
  expect(await page.evaluate(() => window.protectedReads.state("late").aborted)).toBe(true);
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-platform");
  await expect(page.getByRole("heading",{name:"Creation unconfirmed"})).toBeVisible();
  expect(await page.evaluate(() => window.protectedReads.calls.publication)).toBe(1);
});

test("requires fresh validation after a rejected transaction and treats a post-commit denial as uncertain",async ({page}) => {
  await start(page); await configure(page);
  const validation = page.waitForResponse(r => r.url().endsWith("/agent-templates/validate") && r.status() === 200);
  await validate(page);
  const fromTemplate = apiContract.validateAgentTemplate.body.parse((await validation).request().postDataJSON());
  const before = await agents(page);
  expect((await request(page,root + "/agent-profiles",{fromTemplate,profileId:null,expectedVersionId:null,expectedRevision:0})).status).toBe(200);
  const rejected = page.waitForResponse(r => r.url().endsWith("/agent-profiles") && r.status() === 409);
  await enterRequest(page,"publication",() => create(page).click());
  expect((await (await rejected).json()).details).toEqual({publicationOutcome:"rejected"});
  await expect(create(page)).toBeDisabled();
  const added = async () => (await agents(page)).filter(p => !before.some(b => b.id === p.id));
  expect(await added()).toHaveLength(1);
  await click(page,"Back"); await click(page,"Back"); await click(page,"Back");
  await page.getByLabel("Profile name").fill("Reviewed second assistant");
  await click(page,"Continue"); await click(page,"Continue"); await click(page,"Continue"); await validate(page);
  await page.evaluate(() => window.protectedReads.arm("publication","late-denial"));
  await enterRequest(page,"publication",() => create(page).click()); await page.evaluate(() => window.protectedReads.whenEntered("late-denial"));
  await page.evaluate(() => window.protectedReads.release("late-denial","denied"));
  await expect(page.getByRole("heading",{name:"Creation unconfirmed"})).toBeVisible();
  expect(await added()).toHaveLength(2);
  for (const p of await added()) expect((await detail(page,p.id)).versions).toHaveLength(1);
  expect(await page.evaluate(() => window.protectedReads.calls.publication)).toBe(2);
});

test("requires current version review after another publication and fences a held test receipt", async ({page}) => {
  await start(page); await configure(page); await validate(page);
  const publication = page.waitForResponse(r => r.url().endsWith("/agent-profiles") && r.request().method() === "POST");
  await create(page).click();
  const response = await publication;
  const initial = apiContract.publishAgentProfile.responses[200].parse(await response.json()).data;
  const input = apiContract.publishAgentProfile.body.parse(response.request().postDataJSON());
  await click(page,"Test agent");
  await page.getByLabel("Question",{exact:true}).fill(knowledgeQuestion);
  await page.evaluate(() => window.protectedReads.arm("admission","pending-run"));
  await click(page,"Run test");
  await page.evaluate(() => window.protectedReads.whenEntered("pending-run"));
  const current = await detail(page,initial.id);
  const revised = await request(page,root + "/agent-profiles",{...input,profileId:initial.id,expectedRevision:current.revision,expectedVersionId:initial.currentVersionId});
  expect(revised.status).toBe(200);
  await expect(page.getByText(/The current version changed/)).toBeVisible();
  await page.evaluate(() => window.protectedReads.release("pending-run","success"));
  await expect(page.getByRole("region",{name:"Execution interaction"})).toHaveCount(0);
  const attempts = (await runs(page)).filter(r => r.agentProfileId === initial.id);
  expect(attempts).toMatchObject([{profileVersion:1}]);
  const stale = await request(page,root + "/agent-executions",{agentProfileId:initial.id,expectedProfileVersionId:initial.currentVersionId,
    idempotencyKey:"stale-builder-version",knowledgeQuestion:{question:knowledgeQuestion}});
  expect(stale.status).toBe(409);
  expect((await runs(page)).filter(r => r.agentProfileId === initial.id).map(r => r.id)).toEqual(attempts.map(r => r.id));
});

test("clears incompatible selections and requires a fresh review when optional access changes",async ({page}) => {
  await start(page,true); await configure(page,true); await validate(page);
  await click(page,"Back"); await click(page,"Back");
  await page.getByLabel("Consult published knowledge",{exact:true}).check();
  await click(page,"Continue");
  await expect(page.getByRole("button",{name:"Continue",exact:true})).toBeDisabled();
  await click(page,"Back"); await page.getByLabel("Consult published knowledge",{exact:true}).uncheck();
  await click(page,"Continue");
  await expect(page.getByRole("checkbox",{name:/checkout · eu-west-1/})).toBeChecked();
  await page.getByLabel("Eligible AWS connector").selectOption("");
  await expect(page.getByRole("checkbox",{name:/checkout · eu-west-1/})).toHaveCount(0);
  await page.getByLabel("Eligible AWS connector").selectOption({label:"Synthetic checkout AWS"});
  await expect(page.getByRole("checkbox",{name:/checkout · eu-west-1/})).not.toBeChecked();
  await page.getByRole("checkbox",{name:/checkout · eu-west-1/}).check(); await click(page,"Continue");
  await expect(create(page)).toBeDisabled();
});

test("uses exact descriptor defaults and fails closed on an unsupported required input",async ({page}) => {
  await start(page);
  const original = apiContract.getAgentTemplateVersion.responses[200].parse((await request(page,root + "/agent-templates/knowledge-assistant/versions/1")).body).data;
  await click(page,"Choose Knowledge Assistant v1");
  const description = original.inputs.find(f => f.type === "multiline")!;
  const limit = original.inputs.find(f => f.type === "integer")!;
  await expect(page.getByLabel("Description")).toHaveValue(description.defaultValue);
  await page.getByText("Response length",{exact:true}).click();
  const length = page.getByRole("spinbutton");
  await expect(length).toHaveValue(String(limit.defaultValue));
  await expect(length).toHaveAttribute("max",String(limit.maximum));
  await page.getByLabel("Profile name").fill("Bounded profile"); await length.fill(String(limit.maximum + 1));
  await click(page,"Continue");
  await expect(length).toBeVisible();
  expect(await length.evaluate(e => e instanceof HTMLInputElement && e.validity.rangeOverflow)).toBe(true);
  await click(page,"Back");
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      const input = args[0];
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith("/agent-templates/knowledge-assistant/versions/1")) return response;
      const body = await response.json();
      body.data.inputs.push({key:"future",type:"future-control",required:true,label:"Future input"});
      return Response.json(body,{status:response.status});
    };
  });
  await click(page,"Choose Knowledge Assistant v1");
  await expect(page.getByRole("status")).toContainText("one of its inputs is unavailable");
  await expect(page.getByLabel("Profile name")).toHaveCount(0);
});

test("discards a held creation across logout and a generation reset",async ({page}) => {
  await start(page); await configure(page); await validate(page);
  await page.evaluate(() => window.protectedReads.arm("publication","previous-session"));
  await create(page).click();
  await page.evaluate(() => window.protectedReads.whenEntered("previous-session"));
  await logout(page); await login(page,"daniel"); await navigate(page,"Agent Builder");
  await expect(page.getByRole("heading",{name:"Create an agent"})).toBeVisible();
  await loadScenario(page,"lambda-investigation");
  await navigate(page,"Agent Builder");
  await page.evaluate(() => window.protectedReads.release("previous-session","success"));
  await expect(page.getByRole("button",{name:"Choose Lambda Insights v1"})).toBeVisible();
  expect(await page.evaluate(() => window.protectedReads.state("previous-session").aborted)).toBe(true);
  await expect(page.getByRole("heading",{name:"Agent created"})).toHaveCount(0);
});

async function chooseScout(page: Page) {
  await start(page,true);
  expect((await request(page,root + "/members",{email:"olivia@example.test",role:"editor"})).status).toBe(201);
  await logout(page); await login(page,"olivia");
  const access = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page,governance)).body).data;
  const target = access.targets.find(t => t.providerResourceId.endsWith(":checkout") && t.capability === "cloudwatch:metrics");
  expect((await request(page,governance + "/grants",{expectedRevision:access.revision,principalId:"user-daniel",target,
    expiresAt:access.observedAt + 86400000,authorisation:{kind:"background-consent",agentProfileId:"agent-lambda-scout",
      agentProfileVersionId:"agent-lambda-scout-v2",selectionRevision:0,delegationId:null}})).status).toBe(201);
  await logout(page); await login(page,"daniel"); await navigate(page,"Agent Builder");
}

test("previews an exact Scout binding and hands off its reviewed schedule",async ({page}) => {
  await chooseScout(page);
  const before = await request(page,root + "/triggers"), history = await runs(page), profiles = await agents(page);
  await click(page,"Choose Lambda Scout v1"); await page.getByLabel("Scout background binding").selectOption({index:1});
  await page.getByLabel("Monitoring signal").selectOption("Errors"); await page.getByLabel("Threshold (Count)").fill("7");
  const validated = page.waitForResponse(r => r.url().endsWith("/agent-templates/validate") && r.status() === 200);
  await click(page,"Validate monitoring configuration");
  const review = apiContract.validateAgentTemplate.responses[200].parse(await (await validated).json()).data;
  const preview = review.scout!;
  await expect(page.getByRole("status").filter({hasText:"Validated monitoring target"})).toContainText("Sum · Count");
  await page.getByText("Component versions").click();
  await expect(page.locator("details[open]")).toContainText("graph-scout@2");
  await shot(page,"scout");
  await click(page,"Continue to Scout scheduling");
  await expect(page.getByRole("heading",{name:"New monitoring schedule"})).toBeVisible();
  expect(await request(page,root + "/triggers")).toEqual(before); expect(await runs(page)).toEqual(history); expect(await agents(page)).toEqual(profiles);
  await expect(page.getByLabel("Threshold (Count)")).toHaveValue("7");
  await click(page,"Create schedule"); await expect(page.getByRole("heading",{name:"Review monitoring rule"})).toBeVisible();
  await expect(page.getByLabel("Threshold (Count)")).toHaveValue("7");
  const id = await page.getByLabel("Monitoring schedule",{exact:true}).inputValue();
  const triggers = apiContract.listTriggers.responses[200].parse((await request(page,root + "/triggers")).body).data;
  expect(triggers).toHaveLength(apiContract.listTriggers.responses[200].parse(before.body).data.length + 1);
  expect(triggers.find(t => t.id === id)).toMatchObject({generation:review.generation,version:1,status:"active",scoutVersion:0,scoutConfigured:false,
    input:{...preview.binding,monitoring:preview.monitoring,schedule:preview.schedule}});
  await navigate(page,"Agents"); await navigate(page,"Scouts");
  await page.getByLabel("Monitoring schedule",{exact:true}).selectOption(id);
  await expect(page.getByRole("status").filter({hasText:"Monitoring incomplete"})).toBeVisible();
  await expect(page.getByLabel("Threshold (Count)")).toHaveValue("7");
  await expect(page.getByLabel("Threshold (Count)")).toBeDisabled();
  await expect(page.getByLabel("Optional Insights background binding")).toHaveValue("");
  await shot(page,"incomplete-scout");
  const published = page.waitForResponse(r => r.url().endsWith("/scout/versions") && r.request().method() === "POST");
  await click(page,"Save monitoring rule");
  const response = await published;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({generation:review.generation,triggerVersion:1,expectedVersion:0,policy:preview.policy});
  await expect(page.getByRole("heading",{name:"Monitoring state"})).toBeVisible();
  const scout = apiContract.inspectScout.responses[200].parse((await request(page,root + "/triggers/" + id + "/scout")).body).data;
  expect(scout.versions).toMatchObject([{...preview.policy,target:preview.target,agentProfileVersionId:preview.binding.agentProfileVersionId}]);
  expect(scout.readings).toHaveLength(0); expect(await runs(page)).toEqual(history);
});

test("retires a held Scout handoff when the simulation generation changes",async ({page}) => {
  await chooseScout(page);
  await click(page,"Choose Lambda Scout v1"); await page.getByLabel("Scout background binding").selectOption({index:1});
  await page.getByLabel("Threshold (Milliseconds)").fill("7");
  await click(page,"Validate monitoring configuration"); await click(page,"Continue to Scout scheduling");
  const options = async () => apiContract.getTriggerOptions.responses[200].parse((await request(page,root + "/triggers/options")).body).data;
  const old = await options();
  await page.evaluate(() => window.protectedReads.arm("templateReview","retired-scout"));
  await click(page,"Create schedule");
  await page.evaluate(() => window.protectedReads.whenEntered("retired-scout"));
  await loadScenario(page,"lambda-investigation");
  expect((await options()).generation).toBeGreaterThan(old.generation);
  await page.evaluate(() => window.protectedReads.release("retired-scout","success"));
  expect(await page.evaluate(() => window.protectedReads.state("retired-scout").aborted)).toBe(true);
  await navigate(page,"Scouts");
  await expect(page.getByLabel("Scout background binding")).toHaveValue("");
  expect(apiContract.listTriggers.responses[200].parse((await request(page,root + "/triggers")).body).data).toHaveLength(0);
  expect(await runs(page)).toHaveLength(0);
});
