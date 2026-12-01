import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";
import { root, governance, request, grantCheckout } from "./trigger-journeys";
import type {} from "./protected-read-fixture";
import { downloadReport, holdExport, releaseExport } from "./report-download";

const artifactRoot = root + "/artifacts";
const dailyReport = (page: Page) => page.locator("details").filter({ has: page.locator("summary", { hasText: /Daily ·/ }) }).first();

async function clickCapture(page: Page, name: string) {
  const sent = page.waitForResponse(r => r.url().endsWith("/artifacts/capture") && r.request().method() === "POST");
  await dailyReport(page).getByRole("button", { name, exact: true }).click();
  const response = await sent;
  const input = apiContract.captureArtifact.body.parse(response.request().postDataJSON());
  return { response, input };
}

async function loseCaptureReply(page: Page, gate: string) {
  await page.evaluate(id => window.protectedReads.arm("capture", id), gate);
  const sent = await clickCapture(page, "Capture artifact");
  await page.evaluate(id => window.protectedReads.whenEntered(id), gate);
  await expect(dailyReport(page).getByText("Snapshot saved in Artifacts.")).toHaveCount(0);
  await page.evaluate(id => window.protectedReads.release(id, "network"), gate);
  await expect(dailyReport(page).getByRole("alert")).toContainText("Capture unconfirmed");
  return { receipt: apiContract.captureArtifact.responses[201].parse(await sent.response.json()).data, input: sent.input };
}

async function expectVersions(page: Page, id: string, versions: number[]) {
  const artifacts = apiContract.listArtifacts.responses[200].parse((await request(page, artifactRoot)).body).data;
  expect(artifacts.items.map(a => a.id)).toEqual([id]);
  const history = apiContract.listArtifactVersions.responses[200].parse((await request(page, artifactRoot + "/" + id + "/versions")).body).data;
  expect(history.map(v => v.version)).toEqual(versions);
}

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
    if (info.project.name === "mock") {
      await expect(page.getByText(/Browser mock · Native Lambda/)).toBeVisible();
      await expect(page.getByText("No observations.",{exact:true})).toBeVisible();
      await expect(page.getByText("Review replacement monitoring rule",{exact:true})).toHaveCount(1);
    } else {
      await page.evaluate(async () => {
        const path = "/tests/protected-read-fixture.ts";
        const mod: typeof import("./protected-read-fixture") = await import(path);
        window.protectedReads = mod.installProtectedReadBarriers();
      });
      await dailyReport(page).locator("summary").click();
      await expect(dailyReport(page)).toContainText("Retained observations 0");
      const { receipt, input } = await test.step("Recover the committed V1 after losing its acknowledgement", async () => {
        const lost = await loseCaptureReply(page, "unchanged");
        expect(lost.receipt.version).toBe(1);
        const retry = await clickCapture(page, "Retry capture");
        expect(retry.input).toEqual(lost.input);
        expect(apiContract.captureArtifact.responses[201].parse(await retry.response.json()).data).toEqual(lost.receipt);
        await expect(dailyReport(page).getByText("Snapshot saved in Artifacts.")).toBeVisible();
        await expectVersions(page, lost.receipt.artifactId, [1]);
        return lost;
      });
      const pending = await loseCaptureReply(page, "changing");
      expect(pending.receipt).toEqual(receipt);
      expect(pending.input.idempotencyKey).not.toBe(input.idempotencyKey);
      await expect(page.getByRole("heading",{name:"Open episode"})).toBeVisible({timeout:100000});
      await expect(page.getByText("Notification intent · pending",{exact:true})).toBeVisible();
      await expect(page.getByText("Review replacement monitoring rule",{exact:true})).toHaveCount(0);
      await expect(page.getByText(/Lambda Insights · admitted succeeded/)).toBeVisible({timeout:30000});
      await expect(page.locator("details[open]").getByText(/1 distinct window · 1 complete/)).toBeVisible();
      await expect(page.locator("details[open]").getByText(/Scheduled opportunities 1 · Occurrences 1 · Retained observations 1/)).toBeVisible();
      await test.step("Require explicit new capture after the live projection changes", async () => {
        const retry = await clickCapture(page, "Retry capture");
        expect(retry.input).toEqual(pending.input);
        expect(retry.response.status()).toBe(409);
        await expect(dailyReport(page).getByRole("alert")).toContainText("Capture conflict");
        await expect(dailyReport(page).getByRole("button", { name: "Retry capture" })).toHaveCount(0);
        await expectVersions(page, receipt.artifactId, [1]);
        const next = await clickCapture(page, "Start new capture");
        expect(next.input.idempotencyKey).not.toBe(pending.input.idempotencyKey);
        expect(apiContract.captureArtifact.responses[201].parse(await next.response.json()).data).toEqual({ ...receipt, version: 2 });
        await expectVersions(page, receipt.artifactId, [2, 1]);
      });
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
      const selectedId = apiContract.listArtifacts.responses[200].parse((await request(page, artifactRoot)).body).data.items[0]!.id;
      const v2Export = await downloadReport(page, 2, selectedId);
      expect(v2Export.content).toMatchObject({ retainedObservations:1 });
      await expect(snapshot.getByRole("table", { name:"Window measurements" })).toContainText(String(v2Export.content.maximum));
      if (process.env.AGENTCONTEXT_REPORT_EVIDENCE === "1") await snapshot.screenshot({ path:"../../docs/screenshots/m5.05-scout.png" });
      const downloads: string[] = [];
      page.on("download", file => downloads.push(file.suggestedFilename()));
      await page.evaluate(() => window.protectedReads.arm("artifact","v2"));
      await page.evaluate(() => window.protectedReads.whenEntered("v2"));
      await holdExport(page, "v2-export", 2);
      await page.getByLabel("Artifact version").selectOption("1");
      await expect(snapshot).toContainText("Observations 0");
      await page.evaluate(() => window.protectedReads.release("v2","success"));
      await releaseExport(page, "v2-export");
      await expect.poll(() => page.evaluate(() => window.protectedReads.state("v2"))).toMatchObject({aborted:true,completed:true});
      await expect(snapshot).toContainText("Observations 0");
      const v1Export = await downloadReport(page, 1, selectedId);
      expect(v1Export.content).toMatchObject({ retainedObservations:0, maximum:null });
      expect(v1Export.digest).not.toBe(v2Export.digest);
      expect(downloads).toEqual([selectedId + "-v1.json"]);
      await snapshot.getByRole("button",{name:"Open source report"}).click();
      await expect(page.locator("details[open]").getByText(/Retained observations 1/)).toBeVisible();
      await test.step("Archive from V1 after the independent V2 investigation is withdrawn", async () => {
        const metadata = apiContract.listArtifacts.responses[200].parse((await request(page, artifactRoot)).body).data.items[0]!;
        const id = metadata.id, path = artifactRoot + "/" + id;
        const exact = async (v: number) => apiContract.readArtifactVersion.responses[200].parse((await request(page, path + "/versions/" + v)).body).data;
        const first = await exact(1), second = await exact(2);
        expect(first.content).toMatchObject({ investigations: [] });
        expect(second.content).toMatchObject({ investigations: [expect.stringMatching(/^insights-/u)] });
        expect((await request(page, root + "/resource-grants", { resourceType: "agent", resourceId: "agent-lambda-investigator",
          actions: ["agent:execute"], effect: "deny", subjectType: "user", subjectId: "user-daniel", expiresAt: null })).status).toBe(201);
        await navigate(page, "Artifacts");
        await page.getByRole("button", { name: /Lambda Scout daily summary · v1 · active/ }).click();
        await expect(snapshot).toContainText("Observations 0");
        await expect(page.getByLabel("Artifact version").locator("option")).toHaveCount(1);
        const archived = page.waitForResponse(r => r.url().endsWith("/archive") && r.request().method() === "POST");
        await page.getByRole("button", { name: "Archive artifact" }).click();
        expect((await archived).status()).toBe(200);
        await expect(page.getByRole("button", { name: /Lambda Scout daily summary · v1 · archived/ })).toBeVisible();
        expect(await exact(1)).toEqual(first);
        expect(await downloadReport(page, 1, id)).toEqual(v1Export);
        const denied = await request(page, path + "/versions/2/export", { generation: metadata.generation, format:"json" });
        expect(denied.status).toBe(404);
        expect(JSON.stringify(denied.body)).not.toContain(v2Export.digest);
        expect((await request(page, path + "/versions/2")).status).toBe(404);
        await expect(snapshot).not.toContainText(second.version.digest);
        await snapshot.getByRole("button", { name: "Open source report" }).click();
        expect((await clickCapture(page, "Capture artifact")).response.status()).toBe(409);
        await expectVersions(page, first.version.artifactId, [1]);
      });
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
