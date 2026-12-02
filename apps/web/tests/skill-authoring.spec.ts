import { expect, test, type Page } from "@playwright/test";
import { apiContract, authoringLimits, type AuthoringCommandDto, type AuthoringSessionDto } from "@agentcontext/contracts";
import { configureKnowledge, configureLambda, loadScenario, login, logout, navigate } from "./management-journeys";
import { durationQuestion, knowledgeQuestion } from "./execution-journeys";
import { request, root } from "./trigger-journeys";
import type {} from "./protected-read-fixture";

const button = (p: Page, name: string) => p.getByRole("button", { name, exact: true });
async function shot(p: Page, id: string) {
  if (process.env.AGENTCONTEXT_AUTHORING_EVIDENCE === "1")
    await p.locator("main").screenshot({ path: "../../docs/screenshots/m5.08-" + id + ".png" });
}
async function start(p: Page, lambda: boolean) {
  await p.goto("/");
  await login(p, "daniel");
  await loadScenario(p, lambda ? "lambda-investigation" : "knowledge-assistant");
  if (lambda) await configureLambda(p);
  else await configureKnowledge(p);
  await navigate(p, "Skills");
  await button(p, "Create skill with AI").click();
  await p
    .getByLabel("Target agent")
    .selectOption({ label: lambda ? "Checkout latency investigator" : "Reviewed checkout assistant" });
  return openSession(p);
}
const authoringPath = root + "/skill-authoring";
async function openSession(p: Page) {
  const started = p.waitForResponse((r) => r.url().endsWith(authoringPath) && r.request().method() === "POST");
  await button(p, "Start authoring").click();
  return apiContract.startSkillAuthoring.responses[200].parse(await (await started).json()).data;
}
async function change(p: Page, s: AuthoringSessionDto, command: AuthoringCommandDto) {
  const result = await request(p, authoringPath + "/" + s.id, { revision: s.revision, command });
  expect(result.status).toBe(200);
  return apiContract.changeSkillAuthoring.responses[200].parse(result.body).data;
}
async function prepareLambdaDraft(p: Page) {
  let s = await start(p, true);
  s = await change(p, s, {
    kind: "answer",
    field: "objective",
    text: "Review Lambda latency. Inspect error metrics. Prepare a summary."
  });
  s = await change(p, s, { kind: "answer", field: "decision", text: "Investigate p95 over 500 milliseconds." });
  s = await change(p, s, { kind: "answer", field: "window", text: "Look back 60 minutes. Explain missing evidence." });
  s = await change(p, s, { kind: "confirm" });
  return change(p, s, { kind: "generate", replace: false });
}

const catalog = async (p: Page) =>
  apiContract.getAgentCatalog.responses[200].parse((await request(p, root + "/agent-catalog")).body).data.skills;
const submit = async (p: Page) => button(p, "Submit answer").click();
test.afterEach(async ({ page }) => {
  await loadScenario(page, "healthy");
});

for (const lambda of [true, false])
  test("authors and tests a private " + (lambda ? "investigation" : "knowledge skill"), async ({ page }, info) => {
    await start(page, lambda);
    const before = await catalog(page);
    const task = lambda
      ? "Review checkout Lambda latency. Inspect configuration and error metrics. Prepare a summary."
      : "Answer checkout questions using published runbooks. Include citations. Explain missing or conflicting evidence.";
    if (lambda) {
      await page.getByLabel("Task and procedure").fill("Review checkout Lambda logs.");
      await submit(page);
      await expect(page.getByRole("alert")).toContainText("lambda-logs");
      await shot(page, "missing-capability");
    }
    await page.getByLabel("Task and procedure").fill(task);
    if (lambda) await shot(page, "description");
    await submit(page);
    if (lambda) {
      const metric = page.getByLabel("Which latency statistic and threshold define high latency?");
      await expect(metric).toBeVisible();
      await shot(page, "clarification");
      await metric.fill("Investigate p95 above 500 milliseconds.");
      await submit(page);
      await page
        .getByLabel("Which observation window should the investigation cover?")
        .fill("Look back 60 minutes. Explain missing evidence.");
      await submit(page);
    }
    await expect(button(page, "Confirm captured requirements")).toBeVisible();
    if (lambda) await shot(page, "requirements");
    await button(page, "Confirm captured requirements").click();
    await button(page, "Generate skill draft").click();
    await expect(page.getByLabel("Proposed instructions")).toHaveValue(
      new RegExp(lambda ? "500 milliseconds" : "Include citations")
    );
    await page.getByText("Required capabilities and contracts").click();
    if (lambda) await shot(page, "draft");
    await page.getByLabel("Skill name", { exact: true }).fill("Checkout evidence review");
    await button(page, "Save draft edits").click();
    await button(page, "Validate draft").click();
    await expect(button(page, "Publish private version")).toBeVisible();
    if (lambda) await shot(page, "validated");
    expect(await catalog(page)).toHaveLength(before.length);
    await button(page, "Publish private version").click();
    await expect(page.getByRole("heading", { name: "Private version published" })).toBeVisible();
    const skills = await catalog(page),
      skill = skills.find((s) => s.definition.name === "Checkout evidence review")!.definition;
    expect(skills).toHaveLength(before.length + 1);
    expect(skill.scope).toMatchObject({ type: "user", ownerId: "user-daniel" });
    if (lambda) await shot(page, "published");
    await button(page, "Use this skill with my agent").click();
    await expect(button(page, "Test selected skill")).toBeVisible();
    if (lambda) await shot(page, "selection");
    await button(page, "Test selected skill").click();
    await page.getByLabel("Question", { exact: true }).fill(lambda ? durationQuestion : knowledgeQuestion);
    const started = page.waitForResponse(
      (r) => r.url().endsWith("/agent-executions") && r.request().method() === "POST"
    );
    await button(page, "Run test").click();
    const admitted = await started;
    expect(admitted.request().postDataJSON()).toMatchObject({ expectedPersonalSkill: { id: skill.id, version: 1 } });
    const run = apiContract.startAgentRun.responses[202].parse(await admitted.json()).data;
    const protectedSources: string[] = [];
    const result = page.locator(".run-result");
    await expect(result).toContainText(info.project.name === "mock" ? "Browser replay" : "Simulated graph");
    if (info.project.name === "simulated") {
      if (lambda) {
        const report = apiContract.getInvestigationResult.responses[200].parse(
          (await request(page, root + "/investigations/" + run.id + "/result")).body
        ).data;
        expect(report.evidence.some((e) => e.tool.id === "lambda-metrics")).toBe(true);
        await shot(page, "execution");
      } else {
        const answer = apiContract.getKnowledgeAnswer.responses[200].parse(
          (await request(page, root + "/knowledge-questions/" + run.id + "/result")).body
        ).data;
        expect(answer.evidence.length).toBeGreaterThan(0);
        expect(answer.evidence.every((e) => e.citation.collectionId === "collection-checkout")).toBe(true);
        const citation = answer.evidence[0]!.citation;
        const document = "/api/v1/workspaces/" + citation.workspaceId + "/documents/" + citation.documentId;
        protectedSources.push(document, document + "/revisions/" + citation.revisionId + "/chunks/" + citation.chunkId + "/citation");
        await page.getByLabel("Question", { exact: true }).fill("Why was Aerospike selected?");
        await button(page, "Run test").click();
        await expect(result).toContainText("The available published evidence did not establish the requested facts.");
      }
    }
    await button(page, "Finish session").click();
    if (lambda) {
      const card = page
        .getByRole("article")
        .filter({ has: page.getByRole("heading", { name: "Checkout evidence review v1" }) });
      await card.getByRole("button", { name: "Revise with AI" }).click();
      await page.getByLabel("Target agent").selectOption({ label: "Checkout latency investigator" });
      await button(page, "Start authoring").click();
      await page.getByLabel("Proposed instructions").fill(skill.instructions + " Flag uncertain conclusions.");
      await button(page, "Save draft edits").click();
      await button(page, "Validate draft").click();
      await button(page, "Publish private version").click();
      await expect(page.getByRole("heading", { name: "Private version published" })).toBeVisible();
      await button(page, "Finish session").click();
      await expect(page.getByRole("heading", { name: "Checkout evidence review v2" })).toBeVisible();
      await shot(page, "versions");
    }

    // Preserve the generation and the published private version across an actual change of principal.
    await logout(page); await login(page, "taylor");
    expect((await catalog(page)).some(row => row.definition.id === skill.id)).toBe(false);
    const profile = await request(page, root + "/agents/" + run.agentProfileId + "/configuration");
    if (profile.status === 200) expect(apiContract.getProfileConfiguration.responses[200].parse(profile.body).data.privateSelection).toBeNull();
    else expect([403, 404]).toContain(profile.status);
    for (const path of protectedSources) expect([403, 404]).toContain((await request(page, path)).status);
    if (protectedSources.length) {
      const retrieval = await request(page, "/api/v1/workspaces/workspace-checkout/search", { query: knowledgeQuestion });
      if (retrieval.status === 200) expect(apiContract.searchKnowledge.responses[200].parse(retrieval.body).data).toEqual([]);
      else expect([403, 404]).toContain(retrieval.status);
    }
  });

test("reconciles a lost skill acknowledgement after navigation", async ({ page }) => {
  await start(page, false);
  await page
    .getByLabel("Task and procedure")
    .fill("Answer checkout questions with published runbooks. Cite the source and explain missing evidence.");
  await submit(page);
  await button(page, "Confirm captured requirements").click();
  await button(page, "Generate skill draft").click();
  await button(page, "Validate draft").click();
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const mod: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = mod.installProtectedReadBarriers();
    window.protectedReads.arm("authoring", "lost");
  });
  const before = await catalog(page);
  await button(page, "Publish private version").evaluate((b) => {
    (b as HTMLButtonElement).click();
    (b as HTMLButtonElement).click();
  });
  await page.evaluate(() => window.protectedReads.whenEntered("lost"));
  await navigate(page, "Skills");
  await button(page, "Create skill with AI").click();
  await page.evaluate(() => window.protectedReads.release("lost", "network"));
  await expect(page.getByRole("heading", { name: "Review publication outcome" })).toBeVisible();
  await expect(page.getByText(/This session published the private version/)).toBeVisible();
  expect(await page.evaluate(() => window.protectedReads.calls.authoring)).toBe(1);
  expect(await catalog(page)).toHaveLength(before.length + 1);
  await expect(button(page, "Use this skill with my agent")).toHaveCount(0);
  await button(page, "I have reviewed this attempt").click();
  await expect(button(page, "Use this skill with my agent")).toBeVisible();
});

test("holds a failed requirement correction across navigation until manual recovery and revalidation", async ({
  page
}) => {
  let s = await prepareLambdaDraft(page);
  // Spend the real session allowance through the shared operation in both transports.
  while (s.calls < authoringLimits.calls) s = await change(page, s, { kind: "generate", replace: true });
  const original = s.draft!.instructions;
  const before = await catalog(page);
  await navigate(page, "Skills");
  await button(page, "Create skill with AI").click();
  await button(page, "Validate draft").click();
  await expect(button(page, "Publish private version")).toBeEnabled();
  await button(page, "Correct decision rule").click();
  await page.getByLabel("Decision rule", { exact: true }).fill("Investigate p95 over 800 milliseconds.");
  await submit(page);
  await expect(page.getByRole("heading", { name: "Pending requirement correction" })).toBeVisible();
  await navigate(page, "Skills");
  await button(page, "Create skill with AI").click();
  await expect(page.getByRole("alert")).toContainText("budget exhausted");
  await expect(page.getByText("Decision rule · Investigate p95 over 800 milliseconds.")).toBeVisible();
  await expect(button(page, "Publish private version")).toHaveCount(0);
  expect(await catalog(page)).toEqual(before);
  await button(page, "Apply correction manually").click();
  await expect(page.getByLabel("Proposed instructions")).toHaveValue(original);
  await expect(button(page, "Validate draft")).toHaveCount(0);
  const corrected = original.replace("500 milliseconds", "800 milliseconds");
  await page.getByLabel("Proposed instructions").fill(corrected);
  await button(page, "Save draft edits").click();
  await button(page, "Validate draft").click();
  await button(page, "Publish private version").click();
  await expect(page.getByRole("heading", { name: "Private version published" })).toBeVisible();
  const stored = (await catalog(page)).filter((row) => row.definition.id === s.candidate.id);
  expect(stored.map((row) => [row.definition.version, row.definition.instructions])).toEqual([[1, corrected]]);
  await expect(button(page, "Use this skill with my agent")).toBeEnabled();
});

test("reconciles a competing V2 against its transaction after leaving the authoring screen", async ({ page }) => {
  let initial = await prepareLambdaDraft(page);
  initial = await change(page, initial, { kind: "validate" });
  initial = await change(page, initial, { kind: "publish" });
  await button(page, "Finish session").click();
  const base = initial.published!;
  const v1 = (await catalog(page)).find((row) => row.definition.id === base.id)!.definition;
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: v1.name + " v1", exact: true }) });
  await card.getByRole("button", { name: "Revise with AI" }).click();
  await page.getByLabel("Target agent").selectOption({ label: "Checkout latency investigator" });
  const b = await openSession(page);
  const { profileId, versionId, generation } = b;
  const started = await request(page, authoringPath, { profileId, versionId, generation, base });
  let a = apiContract.startSkillAuthoring.responses[200].parse(started.body).data;
  expect(b.candidate).toEqual(a.candidate);
  const winner = v1.instructions + "\nUse the first reviewed procedure.";
  const loser = v1.instructions + "\nUse the second reviewed procedure.";
  a = await change(page, a, {
    kind: "edit",
    content: { name: v1.name, description: v1.description, instructions: winner }
  });
  a = await change(page, a, { kind: "validate" });
  await page.getByLabel("Proposed instructions").fill(loser);
  await button(page, "Save draft edits").click();
  await button(page, "Validate draft").click();
  await expect(button(page, "Publish private version")).toBeEnabled();
  await change(page, a, { kind: "publish" });
  await button(page, "Publish private version").click();
  await expect(page.getByRole("heading", { name: "Review publication outcome" })).toBeVisible();
  await navigate(page, "Skills");
  await button(page, "Create skill with AI").click();
  await button(page, "Check publication outcome").click();
  await expect(page.getByText(/A different publication committed this version/)).toBeVisible();
  await expect(button(page, "Use this skill with my agent")).toHaveCount(0);
  await expect(button(page, "Publish private version")).toHaveCount(0);
  await button(page, "Finish publication review").click();
  const rows = (await catalog(page)).map((row) => row.definition).filter((d) => d.id === base.id);
  expect(rows).toHaveLength(2);
  expect(rows.find((d) => d.version === 1)).toEqual(v1);
  expect(rows.find((d) => d.version === 2)).toMatchObject({
    ...v1,
    version: 2,
    instructions: winner,
    createdAt: expect.any(String)
  });
  const profile = apiContract.getProfileConfiguration.responses[200].parse(
    (await request(page, root + "/agents/" + profileId + "/configuration")).body
  ).data;
  expect(profile.privateSelection).toBeNull();
  const history = apiContract.listAgentRuns.responses[200].parse(
    (await request(page, root + "/agent-executions")).body
  ).data;
  expect(history.runs.filter((run) => run.agentProfileId === profileId)).toEqual([]);
});

test("keeps a local correction when the previous validation acknowledgement arrives", async ({ page }) => {
  await start(page, false);
  await page
    .getByLabel("Task and procedure")
    .fill("Answer checkout questions with published runbooks. Cite sources and flag missing evidence.");
  await submit(page);
  await button(page, "Confirm captured requirements").click();
  await button(page, "Generate skill draft").click();
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const mod: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = mod.installProtectedReadBarriers();
    window.protectedReads.arm("authoring", "review");
  });
  await button(page, "Validate draft").click();
  await page.evaluate(() => window.protectedReads.whenEntered("review"));
  const instructions = page.getByLabel("Proposed instructions");
  await instructions.fill((await instructions.inputValue()) + " Explain conflicting citations.");
  await page.evaluate(() => window.protectedReads.release("review", "success"));
  await expect(button(page, "Publish private version")).toHaveCount(0);
  await button(page, "Save draft edits").click();
  await expect(button(page, "Validate draft")).toBeEnabled();
  await expect(instructions).toHaveValue(/Explain conflicting citations/);
  await expect(button(page, "Publish private version")).toHaveCount(0);
});
