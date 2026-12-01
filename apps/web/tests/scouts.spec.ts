import { expect, test } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";
import { root, governance, request, grantCheckout } from "./trigger-journeys";

test("configures a protected Lambda Scout and inspects its monitoring, handoff and reports", async ({page}, info) => {
  test.setTimeout(180000);
  await page.goto("/"); await login(page,"daniel"); await loadScenario(page,"lambda-investigation");
  try {
    expect((await request(page, root + "/members", { email:"olivia@example.test", role:"editor" })).status).toBe(201);
    await logout(page); await login(page,"olivia");
    const access = await grantCheckout(page,"user-daniel");
    const target = access.targets.find(t => t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":checkout"))!;
    await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-platform");
    await navigate(page,"AWS connectors");
    await page.getByRole("button",{name:"Synthetic checkout AWS",exact:true}).click();
    await page.getByText("Connector access and background consent",{exact:true}).click();
    await page.getByText("Grant Lambda background consent",{exact:true}).click();
    await page.getByLabel("Background profile").selectOption("agent-lambda-scout");
    await page.getByLabel("Executing principal ID").fill("user-daniel");
    await page.getByLabel("private selection revision",{exact:false}).fill("0");
    await page.getByLabel("Exact Lambda resource and capability").selectOption({label:
      target.providerResourceId + " · " + target.region + " · " + target.capability});
    await page.getByLabel("Consent expires at (UTC)").fill(new Date(access.observedAt + 86400000).toISOString().slice(0,16));
    const grant = page.waitForResponse(r => r.url().endsWith("/governance/grants") && r.request().method() === "POST");
    await page.getByRole("button",{name:"Grant exact background consent"}).click();
    expect((await grant).status()).toBe(201);
    await logout(page); await login(page,"daniel"); await navigate(page,"Scouts");
    await page.getByLabel("Scout background binding").selectOption({index:1});
    await page.getByLabel("Monitoring interval").selectOption("once");
    const due = new Date(Math.ceil((Date.now() + 20000) / 60000) * 60000);
    await page.getByLabel("Due at (UTC)").fill(due.toISOString().slice(0,16));
    await page.getByRole("button",{name:"Create schedule",exact:true}).click();
    await page.getByLabel("Threshold (Milliseconds)").fill("0");
    await page.getByLabel("Optional Insights background binding").selectOption({index:1});
    const saved = page.waitForResponse(r => r.url().endsWith("/scout/versions") && r.request().method() === "POST");
    await page.getByRole("button",{name:"Save monitoring rule"}).click();
    expect(apiContract.configureScout.responses[201].parse(await (await saved).json()).data.version).toBe(1);
    await expect(page.getByRole("heading",{name:"Monitoring state"})).toBeVisible();
    let dailyArtifact: string | undefined;
    if (info.project.name === "mock") {
      await expect(page.getByText(/Browser mock · Native Lambda/)).toBeVisible();
      await expect(page.getByText("No observations.",{exact:true})).toBeVisible();
      await expect(page.getByText("Review replacement monitoring rule",{exact:true})).toHaveCount(1);
    } else {
      const triggerId = await page.getByLabel("Monitoring schedule").inputValue();
      const observed = apiContract.inspectScout.responses[200].parse((await request(page,root + "/triggers/" + triggerId + "/scout?scope=current")).body).data;
      const empty = observed.reports![0]!;
      expect(empty.retainedObservations).toBe(0);
      const capture = await request(page,root + "/artifacts/capture",{ generation:observed.definition.generation,idempotencyKey:"before-due",
        source:{ kind:"lambda-scout-summary",triggerId,scoutId:observed.definition.id,scoutVersion:observed.definition.version,
          cadence:empty.cadence,start:empty.interval.start,end:empty.interval.end } });
      dailyArtifact = apiContract.captureArtifact.responses[201].parse(capture.body).data.artifactId;
      await expect(page.getByRole("heading",{name:"Open episode"})).toBeVisible({timeout:100000});
      await expect(page.getByText("Notification intent · pending",{exact:true})).toBeVisible();
      await expect(page.getByText("Review replacement monitoring rule",{exact:true})).toHaveCount(0);
      await expect(page.getByText(/Lambda Insights · admitted succeeded/)).toBeVisible({timeout:30000});
      await page.locator("details").filter({has:page.locator("summary",{hasText:/Daily ·/})}).first().locator("summary").click();
      await expect(page.locator("details[open]").getByText(/1 distinct window · 1 complete/)).toBeVisible();
      await expect(page.locator("details[open]").getByText(/Scheduled opportunities 1 · Occurrences 1 · Retained observations 1/)).toBeVisible();
      const saved = page.waitForResponse(r => r.url().endsWith("/artifacts/capture") && r.request().method() === "POST");
      await page.locator("details[open]").getByRole("button",{name:"Capture artifact"}).click();
      expect(apiContract.captureArtifact.responses[201].parse(await (await saved).json()).data).toEqual({artifactId:dailyArtifact,version:2});
    }
    const screenshot = process.env.AGENTCONTEXT_SCOUT_EVIDENCE === "1"
      ? "../../docs/screenshots/m5.03-" + info.project.name + "-scout.png" : info.outputPath("lambda-scout.png");
    await page.screenshot({ path:screenshot,fullPage:true });
    if (info.project.name === "simulated") {
      await page.getByRole("button",{name:"Inspect execution"}).first().click();
      await expect(page.getByRole("heading",{name:"Lambda measurement evidence"})).toBeVisible();
      await page.getByRole("button",{name:"View trace"}).first().click();
      await expect(page.getByRole("heading",{name:/Trace Explorer/i}).first()).toBeVisible();
      await navigate(page,"Artifacts");
      await page.getByRole("button",{name:/Lambda Scout daily summary/}).click();
      const snapshot = page.getByRole("article",{name:"Immutable snapshot"});
      await expect(snapshot).toContainText("Observations 1");
      await page.evaluate(async () => {
        const path = "/tests/protected-read-fixture.ts";
        const mod: typeof import("./protected-read-fixture") = await import(path);
        window.protectedReads = mod.installProtectedReadBarriers(); window.protectedReads.arm("artifact","v2");
      });
      await page.evaluate(() => window.protectedReads.whenEntered("v2"));
      await page.getByLabel("Artifact version").selectOption("1");
      await expect(snapshot).toContainText("Observations 0");
      await page.evaluate(() => window.protectedReads.release("v2","success"));
      await expect.poll(() => page.evaluate(() => window.protectedReads.state("v2"))).toMatchObject({aborted:true,completed:true});
      await expect(snapshot).toContainText("Observations 0");
      await snapshot.getByRole("button",{name:"Open source report"}).click();
      await expect(page.locator("details[open]").getByText(/Retained observations 1/)).toBeVisible();
    }
  } finally { await loadScenario(page,"healthy"); }
});

test("fences a delayed Scout inspection after withdrawal and accepts an independently reviewed replacement", async ({page}) => {
  await page.goto("/"); await login(page,"daniel"); await loadScenario(page,"lambda-investigation");
  try {
    expect((await request(page,root + "/members",{email:"olivia@example.test",role:"owner"})).status).toBe(201);
    await logout(page); await login(page,"olivia");
    let access = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page,governance)).body).data;
    const target = access.targets.find(t => t.providerResourceId.endsWith(":checkout") && t.capability === "cloudwatch:metrics")!;
    const reviewed = {agentProfileId:"agent-lambda-scout", agentProfileVersionId:"agent-lambda-scout-v2", selectionRevision:0};
    async function consent() {
      access = apiContract.createConnectorGrant.responses[201].parse((await request(page,governance + "/grants",{
        expectedRevision:access.revision, principalId:"user-olivia", target, expiresAt:access.observedAt+86400000,
        authorisation:{kind:"background-consent",...reviewed,delegationId:null} })).body).data;
      return access.grants.at(-1)!.id;
    }
    const original = await consent();
    await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption("workspace-platform");
    await navigate(page,"Scouts"); await page.getByLabel("Scout background binding").selectOption({index:1});
    await page.getByRole("button",{name:"Create schedule",exact:true}).click();
    await page.getByRole("button",{name:"Save monitoring rule"}).click();
    await expect(page.getByText(/Scout v1 ·/)).toBeVisible();
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers(); window.protectedReads.arm("scout","old");
    });
    await page.evaluate(() => window.protectedReads.whenEntered("old"));
    access = apiContract.revokeConnectorGrant.responses[200].parse((await request(page,governance + "/grants/" + original + "/revoke",
      {expectedRevision:access.revision})).body).data;
    await expect(page.getByRole("heading",{name:"Monitoring state"})).toHaveCount(0);
    await page.evaluate(() => window.protectedReads.release("old","success"));
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("old"))).toMatchObject({aborted:true,completed:true});
    await expect(page.getByText(/Scout v1 ·/)).toHaveCount(0);
    await consent(); await page.getByRole("button",{name:"Review replacement schedule"}).click();
    await page.getByLabel("Scout background binding").selectOption({index:1});
    await page.getByLabel("Monitoring signal").selectOption("Errors");
    await page.getByRole("button",{name:"Save replacement schedule"}).click();
    await expect(page.getByText(/Trigger v2 ·/)).toBeVisible();
    await page.getByRole("button",{name:"Save monitoring rule"}).click();
    await expect(page.getByText(/Scout v2 ·/)).toBeVisible();
    await expect(page.getByText(/Scout v1 ·/)).toHaveCount(0);
  } finally { await loadScenario(page,"healthy"); }
});
