import { createHash } from "node:crypto";
import { readFile, realpath, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DemoScenarioId, QaProfileId, type QaCase, type QaCatalogue, type QaJourney } from "@agentcontext/contracts";

function valid(value: unknown, message: string): asserts value {
  if (!value) throw new Error("QA catalogue: " + message);
}

const caseId = /^QA-[A-Z]+-\d{3}$/u;
const journeyId = /^UJ-\d{3}$/u;
const workspaceRow = /^\| `(workspace-[a-z-]+)` · ([^|]+?) \|/u;
const personaIds = (value: string) => [...new Set(value.match(/\bP-[A-Z]+(?:-[A-Z]+)*\b/gu) ?? [])];
const unlink = (value: string) => value.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1");

function scenarioIds(value: string) {
  return [...value.matchAll(/`([^`]+)`/gu)].map(match => DemoScenarioId.parse(match[1]));
}

function runtimeModes(runtime: string): QaCase["modes"] {
  if (runtime === "Mock, Simulated") return ["mock", "simulated"];
  if (runtime === "Simulated") return ["simulated"];
  valid(["Durable local, API-only", "Live-gated", "Unavailable"].includes(runtime), "unknown runtime " + runtime);
  return [];
}

function sections(content: string, id: string) {
  const parts = content.trim().split(/^## /mu);
  const heading = /^# ([A-Z0-9-]+) — (.+)$/u.exec(parts[0]?.trim() ?? "");
  valid(heading?.[1] === id && heading[2], "document heading for " + id);
  const result = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const newline = part.indexOf("\n");
    const name = part.slice(0, newline).trim();
    const body = part.slice(newline + 1).trim();
    valid(newline > 0 && body && !result.has(name), "invalid section " + name + " for " + id);
    result.set(name, body);
  }
  return {
    title: heading[2], all: result,
    get(name: string) {
      const body = result.get(name);
      valid(body, "missing " + name + " for " + id);
      return body;
    }
  };
}

export async function projectQaCatalogue(root: string): Promise<QaCatalogue> {
  const base = await realpath(root);
  async function source(path: string) {
    const file = resolve(base, path);
    valid(await realpath(file) === file, "source must be a regular repository path: " + path);
    const text = await readFile(file, "utf8");
    valid(text.length <= 64_000, "source exceeds limit: " + path);
    return text.replace(/\r\n/gu, "\n");
  }

  async function matrix(directory: string, file: string, idPattern: RegExp, prefix: string) {
    const rows = (await source(directory + "/" + file)).split("\n").filter(line => line.startsWith("| [" + prefix));
    const ids = new Set<string>();
    const paths = new Set<string>();
    valid(rows.length > 0 && rows.length <= 256, file + " row count");
    const entries = rows.map(line => {
      const [link, ...cells] = line.split("|").slice(1, -1).map(value => value.trim());
      const match = /^\[([A-Z0-9-]+)\]\(([a-z0-9/-]+\.md)\)$/u.exec(link ?? "");
      const id = match?.[1];
      const path = match?.[2];
      valid(id && idPattern.test(id) && path && path.endsWith("/" + id.toLowerCase() + ".md") &&
        !ids.has(id) && !paths.has(path) && (directory !== "qa-tests" || path.startsWith("scenarios/")), "invalid or duplicate matrix link " + link);
      ids.add(id);
      paths.add(path);
      return { id, path: directory + "/" + path, cells };
    });
    const discovered = await readdir(join(base, directory), { recursive: true, withFileTypes: true });
    const documents = discovered.filter(entry => entry.isFile() && idPattern.test(entry.name.slice(0, -3).toUpperCase()) &&
      entry.name.endsWith(".md"));
    valid(documents.length === entries.length && documents.every(entry => entries.some(row =>
      resolve(base, row.path) === resolve(entry.parentPath, entry.name))), file + " omits a catalogue document");
    return entries;
  }

  const [testRows, journeyRows, workspaceDoc] = await Promise.all([
    matrix("qa-tests", "TEST-MATRIX.md", caseId, "QA-"),
    matrix("user-journeys", "JOURNEY-MATRIX.md", journeyId, "UJ-"),
    source("qa-tests/fixtures/workspaces.md")
  ]);
  const cases = await Promise.all(testRows.map(async ({ id, path, cells }): Promise<QaCase> => {
    const [feature, title, priority, runtime, personas, scenario, status, coverage] = cells;
    valid(cells.length === 8 && feature && title && runtime && personas && scenario && coverage &&
      (priority === "P0" || priority === "P1" || priority === "P2") &&
      status && ["Executable", "Partial", "Blocked", "Planned"].includes(status), "invalid matrix metadata for " + id);
    const doc = sections(await source(path), id);
    const metadata = new Map(doc.get("Metadata").split("\n").flatMap(line => {
      const match = /^- ([^:]+): (.+)$/u.exec(line);
      return match ? [[match[1]!, match[2]!]] : [];
    }));
    const check: [string, string][] = [["Test ID", id], ["Feature", feature], ["Priority", priority], ["Runtime", runtime], ["Implementation status", status]];
    for (const [key, value] of check) valid(unlink(metadata.get(key) ?? "") === value, key + " differs from matrix for " + id);
    valid(doc.title === title, "title differs from matrix for " + id);
    const workspace = unlink(metadata.get("Workspace") ?? "").replace(/ \(seeded workspaces\)$/u, "");
    valid(workspace && metadata.get("Required fixture") && metadata.get("Related automated tests"), "incomplete metadata for " + id);
    const scenarios = scenarioIds(scenario);
    valid(scenarios.join() === scenarioIds(metadata.get("Scenario") ?? "").join(), "scenario differs from matrix for " + id);
    for (const heading of ["Objective", "Preconditions", "Steps and expected results", "Negative verification", "Evidence to capture", "Cleanup"]) doc.get(heading);
    const instructions = doc.get("Steps and expected results");
    const rows = instructions.split("\n").filter(line => /^\| \d+ \|/u.test(line));
    const steps = rows.map((row, index) => {
      const [number, action, expected, ...extra] = row.split("|").slice(1, -1).map(value => value.trim());
      valid(number === String(index + 1) && action && expected && !extra.length, "invalid manual step for " + id);
      return { action, expected };
    });
    return { id, source: path, title, feature, priority, runtime, modes: runtimeModes(runtime), personas, personaIds: personaIds(personas),
      scenarios, scenario, status, workspace, steps, limitations: doc.get("Known limitations"),
      sections: [...doc.all].filter(([name]) => name !== "Execution status" && (!steps.length || name !== "Steps and expected results")).map(([name, markdown]) => ({ title: name, markdown })) };
  }));
  const knownTests = new Map(cases.map(entry => [entry.id, entry.source]));
  const journeys = await Promise.all(journeyRows.map(async ({ id, path, cells }): Promise<QaJourney> => {
    const [title, personas, runtime, scenario, links, status, profiles] = cells;
    valid(cells.length === 7 && title && personas && runtime && scenario && links && profiles &&
      (status === "Fully executable" || status === "Partial"), "invalid journey row for " + id);
    const doc = sections(await source(path), id);
    valid(doc.title === title && doc.get("Supported runtime") === runtime + ". Availability: **" + status + "**.",
      "journey metadata differs from matrix for " + id);
    const startingState = doc.get("Starting state");
    const scenarios = scenarioIds(scenario);
    valid(scenarios.every(value => startingState.includes("`" + value + "`")), "journey scenario differs from matrix for " + id);
    function linkedCases(markdown: string, from: string) {
      return [...markdown.matchAll(/\[(QA-[A-Z]+-\d{3})\]\(([^)]+)\)/gu)].map(([, testId, target]) => {
        const known = knownTests.get(testId!);
        valid(known && target && resolve(base, from, "..", target) === resolve(base, known), "invalid case link from " + id);
        return testId!;
      });
    }
    const linked = linkedCases(links, "user-journeys/JOURNEY-MATRIX.md");
    const documented = linkedCases(doc.get("Related QA tests"), path);
    valid(linked.length > 0 && new Set(linked).size === linked.length && [...linked].sort().join() === documented.sort().join(),
      "journey test references differ from matrix for " + id);
    const ordered = doc.get("Journey").split(/^### /mu);
    valid(ordered.shift() === "", "journey stages must begin with a heading for " + id);
    const stages = ordered.map((part, index) => {
      const newline = part.indexOf("\n");
      const stageTitle = part.slice(0, newline).trim();
      const markdown = part.slice(newline + 1).trim();
      valid(stageTitle.startsWith("Stage " + (index + 1) + " — ") && markdown, "invalid stage order for " + id);
      return { title: stageTitle, markdown };
    });
    valid(stages.length > 0 && stages.length <= 16, "journey stage count for " + id);
    return { id, source: path, title, runtime, modes: runtimeModes(runtime), scenario, scenarios, personas, personaIds: personaIds(personas),
      status, profiles: profiles.split(", ").map(value => QaProfileId.parse(value.slice(1, -1))), cases: linked, stages, objective: doc.get("Objective"), participants: doc.get("Participants"), startingState,
      finalState: doc.get("Final acceptance"), cleanup: doc.get("Cleanup"), evidence: doc.get("Evidence"),
      recovery: doc.get("Failure and recovery paths"), limitations: doc.get("Known limitations") };
  }));
  const workspaces = workspaceDoc.split("\n").flatMap(line => {
    const match = workspaceRow.exec(line);
    return match ? [{ id: match[1]!, name: match[2]! }] : [];
  });
  valid(workspaces.length > 0 && new Set(workspaces.map(row => row.id)).size === workspaces.length &&
    new Set(workspaces.map(row => row.name)).size === workspaces.length, "invalid fixture workspace references");
  const content = { cases, journeys, workspaces };
  return { ...content, digest: "sha256:" + createHash("sha256").update(JSON.stringify(content)).digest("hex") };
}
