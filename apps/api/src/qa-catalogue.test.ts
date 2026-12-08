import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { projectQaCatalogue } from "./qa-catalogue";

const root = fileURLToPath(new URL("../../../", import.meta.url));

it("projects stable catalogue IDs, linked cases and guided steps deterministically", async () => {
  const catalogue = await projectQaCatalogue(root);
  expect(catalogue.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
  expect((await projectQaCatalogue(root)).digest).toBe(catalogue.digest);
  const ids = new Set(catalogue.cases.map(test => test.id));
  expect(ids.size).toBe(catalogue.cases.length);
  expect(new Set(catalogue.journeys.map(journey => journey.id)).size).toBe(catalogue.journeys.length);
  expect(catalogue.journeys.every(journey => journey.cases.every(id => ids.has(id)))).toBe(true);
  expect(catalogue.cases.find(item => item.id === "QA-AUTH-001")).toMatchObject({
    scenarios: ["healthy"], priority: "P0", modes: ["mock", "simulated"],
    steps: expect.arrayContaining([expect.objectContaining({ expected: expect.stringContaining("Authentication fails") })])
  });
  expect(catalogue.journeys.find(item => item.id === "UJ-025")).toMatchObject({
    cases: ["QA-IAM-001", "QA-USR-003"],
    stages: [expect.objectContaining({ title: "Stage 1 — Workspace owner verifies control" }),
      expect.objectContaining({ title: "Stage 2 — Restricted user attempts access" })]
  });
});
