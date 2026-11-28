import { expect, test, type Page } from "@playwright/test";
import { type RunPage } from "@agentcontext/contracts";
import { login, loadScenario } from "./management-journeys";
import { sendQuestion, selectAgent, knowledgeQuestion } from "./execution-journeys";
import { waitForAppReady } from "./readiness";
import type {} from "./protected-read-fixture";

type Frame = "event" | "empty" | "duplicate" | "heartbeat" | "malformed" | "gap" | "deny" | "drain";
interface StreamLog {
  cursors: (string | null)[];
  ids: string[];
  paths: string[];
  starts: number;
}
declare global {
  interface Window {
    runStreamLog: StreamLog;
  }
}
async function interruptStreams(page: Page, frames: Frame[], waitForQuestion = false) {
  await page.evaluate(
    ({ plan, waitForQuestion }) => {
      const original = window.fetch.bind(window);
      const log = (window.runStreamLog = { cursors: [], ids: [], paths: [], starts: 0 } as StreamLog);
      let previous: RunPage["events"][number] | undefined;
      window.fetch = async (...args) => {
        const request = new Request(args[0], args[1]),
          url = new URL(request.url);
        if (url.pathname.endsWith("/agent-executions") && request.method === "POST") log.starts++;
        const response = await original(...args);
        if (request.headers.get("accept") !== "text/event-stream" || !response.ok) return response;
        // Read the actual authenticated Fastify SSE frames, then cut this delivery at a controlled boundary.
        const wire = await response.text();
        if (request.signal.aborted) throw new DOMException("Disconnected", "AbortError");
        if (waitForQuestion && !log.cursors.length) await window.protectedReads.whenEntered("initial");
        const step = plan[log.cursors.length] ?? "drain";
        log.cursors.push(request.headers.get("last-event-id"));
        log.paths.push(url.pathname);
        if (step === "deny") return new Response(null, { status: 403 });
        let frame = "";
        if (step === "drain") frame = wire;
        else if (step === "malformed") frame = 'event: progress\ndata: {"invalid":true}\n\n';
        else if (step !== "empty") {
          const pages: RunPage[] = wire
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => JSON.parse(l.slice(6)));
          const events = pages.flatMap((p) => p.events);
          const event = step === "duplicate" ? previous : step === "gap" ? events[1] : events[0];
          const base = pages[0]!;
          const delivered = step === "heartbeat" || !event ? [] : [event];
          const page: RunPage = {
            ...base,
            run: { ...base.run, status: "running", completedAt: null, revision: 2 },
            more: delivered.length > 0,
            events: delivered
          };
          frame =
            (delivered.length ? "id: " + event!.eventId + "\n" : "") +
            "event: progress\ndata: " +
            JSON.stringify(page) +
            "\n\n";
          if (step === "event" && event) {
            previous = event;
            log.ids.push(event.eventId);
          }
        }
        return new Response(frame, { headers: { "content-type": "text/event-stream" } });
      };
    },
    { plan: frames, waitForQuestion }
  );
}
test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Physical SSE is supplied by Fastify.");
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await loadScenario(page, "knowledge-assistant");
  await selectAgent(page, "knowledge");
});
test.afterEach(async ({ page }, info) => {
  if (info.project.name === "simulated") await loadScenario(page, "healthy");
});
test("recovers from seven intermittent SSE cuts, missing and duplicate frames on one execution", async ({ page }) => {
  await interruptStreams(page, [
    "event",
    "empty",
    "event",
    "gap",
    "event",
    "duplicate",
    "event",
    "event",
    "empty",
    "event",
    "event",
    "drain"
  ]);
  await sendQuestion(page, knowledgeQuestion);
  await expect(page.getByRole("status").filter({ hasText: "Execution completed" })).toBeVisible({ timeout: 25000 });
  const log = await page.evaluate(() => window.runStreamLog);
  expect(log.starts).toBe(1);
  expect(new Set(log.paths).size).toBe(1);
  const [a, b, c, d, e, f, g] = log.ids;
  expect(log.cursors).toEqual([null, a, a, b, b, c, c, d, e, e, f, g]);
  await page.locator("summary").filter({ hasText: "Execution trace" }).click();
  const trace = await page.locator("details[open] ol li").allTextContents();
  expect(trace.map((r) => Number(r.split(" · ")[0]))).toEqual(trace.map((_, i) => i + 1));
  expect(trace.at(-1)).toContain("succeeded");
});
test("empty, malformed and duplicate frames exhaust retries and manual reconnect resumes the saved cursor", async ({
  page
}) => {
  await interruptStreams(page, ["event", "heartbeat", "malformed", "duplicate", "empty", "drain"]);
  await sendQuestion(page, knowledgeQuestion);
  const manual = page.getByRole("button", { name: "Reconnect progress" });
  await expect(manual).toBeVisible({ timeout: 20000 });
  const before = await page.evaluate(() => window.runStreamLog);
  expect(before.cursors).toEqual([null, ...Array(4).fill(before.ids[0])]);
  await manual.click();
  await expect(page.getByRole("status").filter({ hasText: "Execution completed" })).toBeVisible();
  const after = await page.evaluate(() => window.runStreamLog);
  expect(after.cursors.at(-1)).toBe(before.ids[0]);
  expect(after.starts).toBe(1);
  expect(new Set(after.paths).size).toBe(1);
});
test("access denial stops automatic observation and invalidates protected refresh during reconnect", async ({ page }) => {
  await interruptStreams(page, ["event", "deny", "drain"], true);
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const mod: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = mod.installProtectedReadBarriers();
    window.protectedReads.arm("question", "initial");
  });
  await sendQuestion(page, knowledgeQuestion);
  await expect(page.getByRole("button", { name: "Check access" })).toBeVisible();
  expect(await page.evaluate(() => window.protectedReads.state("initial").aborted)).toBe(true);
  await page.evaluate(() => window.protectedReads.release("initial", "success"));
  await expect(
    page.locator("section[aria-label='Execution interaction']").getByText(knowledgeQuestion, { exact: true })
  ).toHaveCount(0);
  expect(await page.evaluate(() => window.runStreamLog.cursors.length)).toBe(2);
  await page.getByRole("button", { name: "Check access" }).click();
  await expect(page.locator(".run-result")).toBeVisible();
  expect(await page.evaluate(() => window.runStreamLog.starts)).toBe(1);
});
