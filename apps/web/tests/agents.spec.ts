import {resultJourney,selectAgent,sendQuestion,knowledgeQuestion} from "./execution-journeys";
import { configureKnowledge, configureLambda, loadScenario, managedShare, navigate, personalSkill } from "./management-journeys";
import { expect, test } from "@playwright/test";
import { waitForAppReady } from "./readiness";

async function signIn(page: import("@playwright/test").Page, name: string) {
  await page.getByLabel("Email").fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText(`${name.charAt(0).toUpperCase()}${name.slice(1)}`);
}

async function signOut(page: import("@playwright/test").Page) {
  await page.locator(".profile-menu summary").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
}

test.beforeEach(async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  const health = await page.evaluate(async () => {
    const response = await fetch("/api/v1/health");
    return response.json() as Promise<{ mode: string }>;
  });
  expect(health.mode).toBe(testInfo.project.name);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await page.getByRole("button", { name: "Reset demo" }).click();
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "daniel");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
});

for(const kind of ["lambda","knowledge"] as const) {
  test("opens the "+kind+" result, inspects evidence and reopens pinned execution history",async({page},info)=>{
    await loadScenario(page,kind==="lambda"?"lambda-investigation":"knowledge-assistant");
    try{await resultJourney(page,kind,info.project.name,info);}
    finally{await loadScenario(page,"healthy");}
  });
}
test("retries an accepted submission after response loss and reconnects to the same execution",async({page})=>{
  await loadScenario(page,"knowledge-assistant");
  let unblock=()=>{};
  try{
    await selectAgent(page,"knowledge");
    const gate=new Promise<void>(resolve=>{unblock=resolve;});
    await page.exposeFunction("holdFirstPage",()=>gate);
    await page.evaluate(()=>{
      const original=window.fetch.bind(window);
      let starts=0;
      window.fetch=async(...args)=>{
        const raw=args[0], path=raw instanceof Request?raw.url:String(raw);
        const response=await original(...args);
        if(path.endsWith("/agent-executions") && args[1]?.method==="POST" && ++starts===1)throw new TypeError("Response interrupted");
        if(path.includes("/events"))await (window as unknown as {holdFirstPage():Promise<void>}).holdFirstPage();
        return response;
      };
    });
    await sendQuestion(page,knowledgeQuestion);
    await expect(page.getByRole("alert").last()).toBeVisible();
    await page.getByRole("button",{name:"Send question"}).click();
    await expect(page.getByRole("button",{name:"Disconnect progress"})).toBeVisible();
    await page.getByRole("button",{name:"Disconnect progress"}).click();
    await expect(page.getByRole("button",{name:"Reconnect progress"})).toBeVisible();
    unblock();
    await page.getByRole("button",{name:"Reconnect progress"}).click();
    await expect(page.getByRole("heading",{name:"Knowledge answer"})).toBeVisible();
    await navigate(page,"Executions");
    await expect(page.locator(".clean-list button").filter({hasText:"Knowledge Assistant"})).toHaveCount(1);
  }finally{unblock();await loadScenario(page,"healthy");}
});
test("keeps a cancellation race authoritative and removes old execution content on workspace switch",async({page})=>{
  await loadScenario(page,"knowledge-assistant");
  let release!:()=>void;
  const hold=new Promise<void>(r=>{release=r;});
  await page.exposeFunction("holdRunDelivery",()=>hold);
  try{
    await selectAgent(page,"knowledge");
    await page.evaluate(()=>{
      const original=window.fetch.bind(window);
      window.fetch=async(...args)=>{
        const response=await original(...args),target=args[0],path=target instanceof Request?target.url:String(target);
        if(path.includes("/events"))await (window as unknown as {holdRunDelivery():Promise<void>}).holdRunDelivery();
        return response;
      };
    });
    await sendQuestion(page,knowledgeQuestion);
    await page.getByRole("button",{name:"Request cancellation"}).click();
    await expect(page.getByText(/^(Execution already completed|Cancellation requested|Cancellation confirmed)\./)).toBeVisible();
    await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-cloud");
    release();
    await expect(page.getByRole("region",{name:"Execution interaction"})).toHaveCount(0);
    await expect(page.getByText(knowledgeQuestion,{exact:true})).toHaveCount(0);
  }finally{release();await loadScenario(page,"healthy");}
});
test("presents supported and missing knowledge facets together in a partial answer",async({page},info)=>{
  test.skip(info.project.name!=="simulated","Grounded knowledge claims require the simulated graph.");
  await loadScenario(page,"knowledge-assistant");
  try{
    await selectAgent(page,"knowledge");
    await sendQuestion(page,"Which queue does checkout use, and how is its retry configured?");
    const result=page.locator(".run-result");
    await expect(result).toContainText("partial");
    await expect(result).toContainText("missing");
    await expect(result).toContainText("supported");
    await expect(result.getByRole("button",{name:"Inspect citation"}).first()).toBeVisible();
  }finally{await loadScenario(page,"healthy");}
});
test("withdraws a completed answer and its citation when execution access is revoked",async({page},info)=>{
  await loadScenario(page,"knowledge-assistant");
  try {
    await navigate(page,"Agents");
    await page.getByRole("button",{name:"Knowledge Assistant",exact:true}).click();
    await page.getByRole("button",{name:"Execute agent"}).click();
    await sendQuestion(page,knowledgeQuestion);
    const result=page.locator(".run-result");
    await expect(result).toBeVisible();
    if(info.project.name==="simulated"){
      await result.getByRole("button",{name:"Inspect citation"}).first().click();
      await expect(page.getByRole("region",{name:"Exact citation"})).toBeVisible();
    }
    const status=await page.evaluate(async()=>{
      const csrf=document.cookie.split("; ").find(c=>c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
      const response=await fetch("/api/v1/workspaces/workspace-platform/resource-grants",{method:"POST",
        headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify({resourceId:"agent-knowledge-assistant",resourceType:"agent",subjectType:"user",subjectId:"user-daniel",effect:"deny",actions:["agent:execute"],expiresAt:null})});
      window.dispatchEvent(new Event("focus"));
      return response.status;
    });
    expect(status).toBe(201);
    await expect(page.getByText(/Protected execution content has been cleared/)).toBeVisible();
    await expect(result).toHaveCount(0);
    await expect(page.getByText(knowledgeQuestion,{exact:true})).toHaveCount(0);
  }finally{await loadScenario(page,"healthy");}
});
test("clears an open protected result when its session ends",async({page})=>{
  await loadScenario(page,"knowledge-assistant");
  try{
    await selectAgent(page,"knowledge");
    await sendQuestion(page,knowledgeQuestion);
    await expect(page.getByRole("heading",{name:"Knowledge answer"})).toBeVisible();
    await page.evaluate(async()=>{
      const csrf=document.cookie.split("; ").find(c=>c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
      await fetch("/api/v1/auth/logout",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrf},body:"{}"});
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.getByRole("heading",{name:"Knowledge answer"})).toHaveCount(0);
    await expect(page.getByText(knowledgeQuestion,{exact:true})).toHaveCount(0);
  }finally{
    if(await page.getByRole("heading",{name:"Welcome back"}).isVisible())await signIn(page,"daniel");
    await loadScenario(page,"healthy");
  }
});

test("configures Knowledge Assistant, publishes a new version and inspects history", async ({ page }) => {
  await loadScenario(page, "knowledge-assistant");
  try {
    await configureKnowledge(page);
    await page.getByRole("button", { name: "Edit configuration" }).click();
    await page.getByLabel("Description", { exact: true }).fill("Includes reviewed checkout documentation");
    await page.getByRole("button", { name: "Review configuration" }).click();
    await page.getByRole("button", { name: "Save profile version" }).click();
    await expect(page.getByText("Version 2 · Current", { exact: true })).toBeVisible();
    await page.locator("summary").filter({ hasText: /^Version 1$/ }).click();
    await expect(page.locator("details[open] pre")).toContainText("search-published");
  } finally {
    await loadScenario(page, "healthy");
  }
});
test("binds Lambda Insights to verified Managed resources and selects a personal skill",async({page})=>{
  await configureLambda(page);
  await personalSkill(page);
  await navigate(page,"Agents");
  await page.getByRole("button",{name:"Checkout latency investigator",exact:true}).click();
  await page.getByRole("combobox",{name:"Personal skill"}).selectOption({label:"Personal latency triage v1"});
  await page.getByRole("button",{name:"Save my selection"}).click();
  await expect(page.getByRole("status")).toContainText("Personal selection saved");
  await signOut(page);await signIn(page,"jordan");await navigate(page,"Skills");
  await expect(page.getByRole("heading",{name:"Skills",exact:true})).toBeVisible();
  await expect(page.getByText("Personal latency triage",{exact:false})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"New skill"})).toHaveCount(0);
  await navigate(page,"Agents");await page.getByRole("button",{name:"Checkout latency investigator",exact:true}).click();
  await expect(page.getByText(/Read-only access/)).toBeVisible();
  await expect(page.getByRole("button",{name:"Edit configuration"})).toHaveCount(0);
});
test("resolves an incompatible saved personal skill after a shared profile update", async ({ page }) => {
  await loadScenario(page, "lambda-investigation");
  try {
    await configureLambda(page, true);
    await personalSkill(page, true);
    await navigate(page, "Agents");
    await page.getByRole("button", { name: "Checkout latency investigator", exact: true }).click();
    const choice = page.getByRole("combobox", { name: "Personal skill" });
    const save = page.getByRole("button", { name: "Save my selection" });
    await choice.selectOption({ label: "Personal latency triage v1" });
    await expect(page.getByText(/Current selection · Profile defaults/)).toBeVisible();
    await save.click();
    await expect(page.getByRole("status")).toContainText("Personal selection saved");
    await page.getByRole("button", {name:"Edit configuration"}).click();
    await page.getByRole("checkbox", {name:"lambda-logs@1",exact:true}).uncheck();
    await page.getByRole("button", {name:"Review configuration"}).click();
    await page.getByRole("button", {name:"Save profile version"}).click();
    await expect(page.getByText("Version 2 · Current", {exact:true})).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("incompatible with the current profile");
    await expect(page.getByText("Effective execution readiness · Unavailable")).toBeVisible();
    await navigate(page,"My Agents");
    await page.getByLabel("Agent profile").selectOption({label:"Checkout latency investigator · active"});
    await expect(page.getByText("Execution unavailable",{exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"Send question"})).toHaveCount(0);
    await page.getByRole("button",{name:"Review profile configuration"}).click();
    await choice.selectOption({label:"Use shared configuration"});
    await expect(page.getByRole("alert")).toContainText("incompatible");
    await save.click();
    await expect(page.getByText("Effective execution readiness · Ready")).toBeVisible();
    await expect(page.getByText(/Current selection · Profile defaults/)).toBeVisible();
    await expect(save).toBeDisabled();
  } finally {
    await loadScenario(page, "healthy");
  }
});

test("verifies a Managed connector, shares one resource and revokes the share",async({page})=>{
  await managedShare(page);
});
test("verifies an Independent connector and explicitly renews its synthetic configuration",async({page})=>{
  await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-cloud");
  await navigate(page,"Workspace settings");
  await page.getByLabel("Connector access mode").selectOption("independent");
  await page.getByRole("button",{name:"Save workspace",exact:true}).click();
  await navigate(page,"AWS connectors");
  await page.getByRole("button",{name:"Independent setup"}).click();
  await page.getByLabel("Connector name").fill("Workspace Lambda");
  await page.getByLabel("Synthetic account ID").fill("000000000000");
  await page.getByRole("combobox",{name:"Authentication"}).selectOption("temporary-session");
  await page.getByRole("button",{name:"Create synthetic connector"}).click();
  await page.getByRole("button",{name:"Verify connector"}).click();
  await expect(page.getByRole("heading",{name:"Workspace Lambda · connected"})).toBeVisible();
  await expect(page.getByText(/Session expires/)).toBeVisible();
  await page.getByRole("button",{name:"Configure or renew"}).click();
  page.once("dialog",d=>void d.accept());
  await page.getByRole("button",{name:"Apply configuration"}).click();
  await expect(page.getByRole("heading",{name:"Workspace Lambda · pending_setup"})).toBeVisible();
  await page.getByRole("button",{name:"Verify connector"}).click();
  await expect(page.getByRole("heading",{name:"Workspace Lambda · connected"})).toBeVisible();
});
test("isolates a delayed catalog response when switching Agent Workspaces",async({page})=>{
  let observed!:()=>void;
  const received=new Promise<void>(resolve=>{observed=resolve;});
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let done!:()=>void;
  const completed=new Promise<void>(resolve=>{done=resolve;});
  await page.exposeFunction("holdCatalog",()=>{observed();return gate;});
  await page.exposeFunction("catalogReturned",done);
  await page.evaluate(()=>{
    const fetchOriginal=window.fetch.bind(window);
    const signals=window as unknown as Window & {holdCatalog():Promise<void>;catalogReturned():Promise<void>};
    window.fetch=async(...args)=>{
      const result=await fetchOriginal(...args);
      const request=args[0];
      const path=request instanceof Request ? request.url : String(request);
      if(path.endsWith("/workspace-platform/agent-catalog")){
        await signals.holdCatalog();
        await signals.catalogReturned();
      }
      return result;
    };
  });
  try {
    await navigate(page,"Agent Catalog");
    await received;
    await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-cloud");
    await expect(page.getByText(/Choose a versioned agent type for Cloud Operations Agents/)).toBeVisible();
    release();
    await completed;
    await expect(page.getByText(/Choose a versioned agent type for Cloud Operations Agents/)).toBeVisible();
    await expect(page.getByText(/Choose a versioned agent type for Platform Engineering Agents/)).toHaveCount(0);
  } finally {release();}
});
test("rejects a stale browser edit without replacing the winning version",async({page})=>{
  await configureLambda(page);
  await page.getByRole("button",{name:"Edit configuration"}).click();
  await page.getByLabel("Description",{exact:true}).fill("Stale edit");
  await page.getByRole("button",{name:"Review configuration"}).click();
  await expect(page.getByRole("button",{name:"Save profile version"})).toBeEnabled();
  const winner=await page.evaluate(async()=>{
    const root="/api/v1/workspaces/workspace-platform";
    const agents=await (await fetch(root+"/agents")).json() as {data:{id:string;name:string}[]};
    const id=agents.data.find(a=>a.name==="Checkout latency investigator")!.id;
    const detail=await (await fetch(root+"/agents/"+id+"/configuration")).json() as {data:{revision:number;profile:{currentVersionId:string};versions:{configuration:Record<string,unknown>}[]}};
    const {id:_id,version:_version,agentProfileId:_profile,createdAt:_at,createdBy:_by,...composition}=detail.data.versions[0]!.configuration;
    const csrf=document.cookie.split("; ").find(v=>v.startsWith("agentcontext_csrf="))!.slice("agentcontext_csrf=".length);
    const response=await fetch(root+"/agent-profiles",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrf},
      body:JSON.stringify({profileId:id,expectedRevision:detail.data.revision,expectedVersionId:detail.data.profile.currentVersionId,
        name:"Checkout latency investigator",description:"Winning edit",composition})});
    return response.status;
  });
  expect(winner).toBe(200);
  await page.getByRole("button",{name:"Save profile version"}).click();
  await expect(page.getByRole("alert").first()).toContainText(/refresh|newer|changed/i);
});

test("lists seeded agents and creates a subsequent read", async ({ page }) => {
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Checkout Knowledge")).toBeVisible();

  await page.getByLabel("Agent name").fill("E2E Investigator");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("E2E Investigator")).toBeVisible();
  await page.getByLabel("Workspace").selectOption("workspace-cloud");
  await page.getByLabel("Workspace").selectOption("workspace-platform");
  await expect(page.getByText("E2E Investigator")).toBeVisible();
});

test("rejects invalid input with a typed error", async ({ page }) => {
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("alert")).toContainText("Invalid request");
});

test("selects and changes workspace connector modes", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("Mode browser workspace");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await expect(create.getByLabel("Connector access mode")).toHaveValue("managed");
  await create.getByLabel("Connector access mode").selectOption("independent");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Workspace settings: Mode browser workspace" })).toBeVisible();
  await expect(page.getByLabel("Connector access mode")).toHaveValue("independent");
  await page.getByLabel("Connector access mode").selectOption("managed");
  await page.getByRole("button", { name: "Save workspace" }).click();
  const workspaceId = await page.getByRole("combobox", { name: "Workspace", exact: true }).inputValue();
  await expect.poll(() => page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(id)}`);
    if (!response.ok) throw new Error(`Workspace request failed: ${response.status}`);
    return (await response.json() as { data: { connectorAccessMode: string } }).data.connectorAccessMode;
  }, workspaceId)).toBe("managed");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByText("Managed workspaces use resources explicitly shared by the organisation.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create connector" })).toHaveCount(0);
});

test("shares a simulated organisation connector with a managed workspace", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await page.getByLabel("Organisation connector name").fill("Browser shared Git");
  await page.getByRole("button", { name: "Create organisation connector" }).click();
  const card = page.locator("article").filter({ has: page.getByRole("heading", { name: "Browser shared Git (github)" }) });
  await expect(card).toBeVisible();
  await card.getByLabel("Share workspace").selectOption("workspace-engineering");
  await card.getByLabel("Checkout repository").check();
  await card.getByRole("button", { name: "Save connector share" }).click();
  await expect(card.getByText("Share status: active")).toBeVisible();
  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Browser shared Git (github, active)" })).toBeVisible();
  await page.getByLabel("Source type").selectOption("git");
  await page.getByLabel("Source name").fill("Shared browser source");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Browser shared Git" });
  await page.getByLabel("Shared resource").selectOption({ label: "Checkout repository" });
  await expect(page.getByLabel("Shared resource").locator("option")).toHaveCount(2);
  await page.getByRole("button", { name: "Create source" }).click();
  await expect(page.getByRole("heading", { name: "Edit source: Shared browser source" })).toBeVisible();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.getByText("Snapshots created; ingestion job queued.")).toBeVisible();
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  const restoredCard = page.locator("article").filter({ has: page.getByRole("heading", { name: "Browser shared Git (github)" }) });
  await restoredCard.getByLabel("Share workspace").selectOption("workspace-engineering");
  await restoredCard.getByRole("button", { name: "Revoke connector share" }).click();
  await expect(restoredCard.getByText("Share status: revoked")).toBeVisible();
  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByText("No sources configured.")).toBeVisible();
  await expect(page.getByText("Shared browser source")).toHaveCount(0);
});

test("selects explicitly shared Confluence pages and page trees in Managed mode", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await page.getByLabel("Organisation connector name").fill("Browser shared Confluence");
  await page.getByLabel("Organisation connector provider").selectOption("confluence");
  await page.getByRole("button", { name: "Create organisation connector" }).click();
  const card = page.locator("article").filter({
    has: page.getByRole("heading", { name: "Browser shared Confluence (confluence)" })
  });
  await expect(card).toBeVisible();
  await card.getByLabel("Share workspace").selectOption("workspace-engineering");
  await card.getByLabel("Checkout architecture page", { exact: true }).check();
  await card.getByLabel("Checkout architecture page tree", { exact: true }).check();
  await card.getByRole("button", { name: "Save connector share" }).click();
  await expect(card.getByText("Share status: active")).toBeVisible();

  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await page.getByLabel("Source type").selectOption("confluence");
  await page.getByLabel("Source name").fill("Shared page tree");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Browser shared Confluence" });
  await page.getByLabel("Shared resource").selectOption({ label: "Checkout architecture page tree" });
  await page.getByRole("button", { name: "Preview selection" }).click();
  await expect(page.getByText("Synthetic Confluence page tree", { exact: false })).toBeVisible();
});

test("allows an organisation owner to restrict and restore independent connectors", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
  try {
    await page.getByRole("button", { name: "Block independent connectors" }).click();
    await expect(page.getByText("Independent connectors: blocked")).toBeVisible();
    await page.getByRole("button", { name: "Allow independent connectors" }).click();
    await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
  } finally {
    const allow = page.getByRole("button", { name: "Allow independent connectors" });
    if (await allow.isVisible()) {
      await allow.click();
      await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
    }
  }
});

test("configures publication policy", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("Publication policy workspace");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByLabel("Configured publication policy")).toHaveValue("require-independent-reviewer");
  await page.getByLabel("Configured publication policy").selectOption("allow-owner-self-approval");
  await page.getByRole("button", { name: "Save publication policy" }).click();
  await expect(page.getByText("Effective policy: allow-owner-self-approval.")).toBeVisible();
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  try {
    await page.getByRole("button", { name: "Require independent review" }).click();
    await expect(page.getByText("Independent review: required")).toBeVisible();
    await page.getByRole("button", { name: "Workspaces", exact: true }).click();
    await expect(page.getByText("Effective policy: require-independent-reviewer.")).toBeVisible();
  } finally {
    await page.getByRole("button", { name: "Organisation", exact: true }).click();
    const allow = page.getByRole("button", { name: "Allow workspace choice" });
    if (await allow.isVisible()) {
      await allow.click();
      await expect(page.getByText("Independent review: workspace choice")).toBeVisible();
    }
  }
});

test("creates a workspace, invites a new user and requires password replacement", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("E2E Knowledge");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true }).locator("option:checked")).toHaveText("E2E Knowledge");
  await expect(page.getByRole("heading", { name: "Workspace settings: E2E Knowledge" })).toBeVisible();
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await page.getByRole("button", { name: "Invite member" }).click();
  const invite = page.getByRole("dialog", { name: "Invite member" });
  await invite.getByLabel("Email").fill("new-person@example.test");
  await invite.getByRole("button", { name: "Add member" }).click();
  const passwordDialog = page.getByRole("dialog", { name: "Temporary password" });
  await expect(passwordDialog).toBeVisible();
  const temporaryPassword = await passwordDialog.locator("code").innerText();
  await passwordDialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("new-person@example.test")).toBeVisible();
  await signOut(page);
  await page.getByLabel("Email").fill("new-person@example.test");
  await page.getByLabel("Password", { exact: true }).fill(temporaryPassword);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Change your temporary password" })).toBeVisible();
  await page.getByLabel("Current password").fill(temporaryPassword);
  await page.getByLabel("New password").fill("synthetic-new-password-2026");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.locator("summary")).toHaveText("new-person");
});

test("manages resource access and inspects audit events", async ({ page }) => {
  await page.getByRole("button", { name: "Roles and permissions" }).click();
  await expect(page.getByText("permission:manage")).toBeVisible();
  await page.getByRole("button", { name: "Resource access" }).click();
  await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("agent-lambda-investigator");
  await page.getByRole("combobox", { name: "Subject", exact: true }).selectOption("user-jordan");
  await page.getByRole("button", { name: "Add grant" }).click();
  await expect(page.getByText("user-jordan", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Evaluate access" }).click();
  await expect(page.getByRole("status")).toContainText("Denied: EXPLICIT_DENY");
  await signOut(page);
  await page.getByLabel("Email").fill("jordan@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Jordan");
  await expect(page.getByText("Lambda Investigator")).not.toBeVisible();
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Audit logs" }).click();
  await page.getByLabel("Filter by action").fill("resource-grant:add");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(page.getByText("resource-grant:add", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Details" }).first().click();
  await expect(page.getByRole("dialog", { name: "Audit event" })).toContainText("resource-grant:add");
});

test("shows live governance data and planned navigation", async ({ page }) => {
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
  await expect(page.getByText("Accessible workspaces", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Collections" }).click();
  await expect(page.getByText("Select a knowledge workspace.")).toBeVisible();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Workspace", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Governance", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Governance overview" })).toBeVisible();
});

test("adds existing users to an agent workspace and enforces editor and viewer roles", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("E2E Agent Workspace");
  await create.getByLabel("Workspace type").selectOption("agent");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true }).locator("option:checked"))
    .toHaveText("E2E Agent Workspace");
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  for (const [email, role] of [["alex@example.test", "editor"], ["jordan@example.test", "viewer"]] as const) {
    await page.getByRole("button", { name: "Invite member" }).click();
    const invite = page.getByRole("dialog", { name: "Invite member" });
    await invite.getByLabel("Email").fill(email);
    await invite.getByLabel("Workspace role").selectOption(role);
    await invite.getByRole("button", { name: "Add member" }).click();
    await expect(invite).not.toBeVisible();
    await expect(page.getByRole("dialog", { name: "Temporary password" })).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: email })).toBeVisible();
  }
  await signOut(page);
  await signIn(page, "alex");
  const selector = page.getByRole("combobox", { name: "Workspace", exact: true });
  await expect(selector.locator("option", { hasText: "E2E Agent Workspace" })).toHaveCount(1);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await page.getByLabel("Agent name").fill("Editor Agent");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await selector.selectOption("workspace-platform");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Editor Agent", { exact: true })).toHaveCount(0);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await signOut(page);
  await signIn(page, "jordan");
  await expect(selector.locator("option", { hasText: "E2E Agent Workspace" })).toHaveCount(1);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create agent" })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Viewer Agent" })).toHaveCount(0);
});

test("administers user status and returns to sign-in after self-revocation", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const alex = page.getByRole("row").filter({ hasText: "alex@example.test" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await alex.getByRole("button", { name: "Suspend" }).click();
  await expect(alex).toContainText("suspended");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await alex.getByRole("button", { name: "Activate" }).click();
  await expect(alex).toContainText("active");
  const olivia = page.getByRole("row").filter({ hasText: "olivia@example.test" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await olivia.getByRole("button", { name: "Revoke sessions" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("surfaces denied governance access without exposing controls", async ({ page }) => {
  await signOut(page);
  await page.getByLabel("Email").fill("jordan@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Jordan");
  await page.getByRole("button", { name: "Resource access" }).click();
  await expect(page.getByText("Resource access management requires workspace resource access and permission to manage grants.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add grant" })).toHaveCount(0);
});

test("labels admin-only workspaces without requesting protected agents", async ({ page }) => {
  await signOut(page);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/workspaces/workspace-platform/agents")) requests.push(request.url());
  });
  await signIn(page, "olivia");
  await expect(page.getByLabel("Workspace").locator("option:checked")).toContainText("(admin only)");
  await expect(page.getByText("Administrative access only. Join this workspace to access resources.")).toBeVisible();
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: "Platform Engineering Agents" })).toContainText("Admin only");
  expect(requests).toHaveLength(0);
});

test("shows workspace-scoped audit to a workspace owner", async ({ page }) => {
  await page.getByRole("button", { name: "Audit logs" }).click();
  await expect(page.getByText("Workspace: Platform Engineering Agents")).toBeVisible();
  await expect(page.getByRole("cell", { name: "workspace-platform" }).first()).toBeVisible();
  await expect(page.getByLabel("Filter by workspace ID")).toHaveCount(0);
  await page.getByRole("button", { name: "Details" }).first().click();
  await expect(page.getByRole("dialog", { name: "Audit event" })).toContainText("workspace-platform");
});

test("clears the previous identity after a session is revoked", async ({ page }) => {
  const status = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    if (!csrf) throw new Error("Missing CSRF cookie");
    const response = await fetch("/api/v1/auth/logout", {
      method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: "{}"
    });
    return response.status;
  });
  expect(status).toBe(204);
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("Lambda Investigator")).toHaveCount(0);
  await signIn(page, "jordan");
  await expect(page.getByRole("button", { name: "Create agent" })).toHaveCount(0);
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await expect(page.getByText("Membership administration is not available for your role.")).toBeVisible();
});

test("keeps a valid session when a password change uses an incorrect password", async ({ page }) => {
  await page.locator("summary").click();
  await page.getByRole("group").getByRole("button", { name: "Profile", exact: true }).click();
  await page.getByLabel("Current password").fill("incorrect-password");
  await page.getByLabel("New password").fill("synthetic-new-password-2026");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator("summary")).toHaveText("Daniel");
});

test("isolates a delayed protected response across an identity change", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "simulated", "The browser mock handles requests in its service worker.");
  let release!: () => void;
  let markReceived!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const received = new Promise<void>((resolve) => { markReceived = resolve; });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  await page.route("**/api/v1/workspaces/workspace-platform/members", async (route) => {
    try {
      const response = await route.fetch();
      markReceived();
      await gate;
      try {
        await route.fulfill({ response });
      } catch (error) {
        if (!(error instanceof Error) || !/aborted|closed|invalid interception/i.test(error.message)) throw error;
      }
    } finally { finish(); }
  });
  try {
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await received;
    await signOut(page);
    await signIn(page, "jordan");
    release();
    await finished;
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await expect(page.getByText("Membership administration is not available for your role.")).toBeVisible();
    await expect(page.getByText("daniel@example.test")).toHaveCount(0);
  } finally { release(); }
});

test("loads a scenario and restores the healthy demo", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await expect(page.getByText("Current scenario:")).toContainText("Healthy organisation");
  await expect(page.getByText("daniel@example.test")).toBeVisible();
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("new-organisation");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Load scenario" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "olivia");
  await expect(page.getByRole("combobox", { name: "Workspace" })).toHaveValue("");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await expect(page.getByText("Current scenario:")).toContainText("New organisation");
  await expect(page.getByText("daniel@example.test")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("healthy");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Load scenario" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "daniel");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
});

test("preserves promoted organisation owners across demo reset", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const role = page.getByRole("combobox", { name: "Organisation role for Alex" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await role.selectOption("organisation-owner");
  await expect(role).toHaveValue("organisation-owner");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await page.getByRole("button", { name: "Reset demo" }).click();
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const restored = page.getByRole("combobox", { name: "Organisation role for Alex" });
  await expect(restored).toHaveValue("organisation-owner");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await restored.selectOption("organisation-member");
  await expect(restored).toHaveValue("organisation-member");
});
