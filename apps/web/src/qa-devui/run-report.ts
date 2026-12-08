import type { QaCatalogue } from "@agentcontext/contracts";
import { outcomeLabel, journeyProgress, lastAttempt, safeDefect, sanitizeNotes, stageKey, summarize,
  type Attempt, type ManualRun, type Provenance } from "./run-model";

function text(value: string) {
  // Encode punctuation too, including dots and colons used by Markdown autolinks.
  return value.replace(/\s+/gu, " ").trim().replace(/[^\p{L}\p{M}\p{N} ]/gu, value => "&#" + value.codePointAt(0) + ";");
}

function context(value: Provenance) {
  return text([value.mode, "profile " + value.profile, "fixture version " + value.version, "scenario " + value.scenario,
    "generation " + value.generation, "revision " + value.revision, "actor " + value.actor + " (" + value.persona + ")",
    "workspace " + (value.workspace ?? "unavailable or outside the public fixture catalogue")].join(" · "));
}

function lines(attempts: Attempt[], exporter: string) {
  if (!attempts.length) return ["- Not run"];
  return attempts.flatMap((attempt, index) => {
    const row = ["- Attempt " + (index + 1) + " · " + outcomeLabel[attempt.outcome] + " · " + attempt.reason +
      " · Execution " + attempt.executionOrder + " · " + text(attempt.at), "  - " + context(attempt.context)];
    if (attempt.context.actor === exporter) {
      if (attempt.notes) row.push("  - Observation · " + text(sanitizeNotes(attempt.notes)));
      if (safeDefect(attempt.defect)) row.push("  - Defect · " + text(safeDefect(attempt.defect)));
    } else if (attempt.privateNotes || attempt.notes || attempt.defect) {
      row.push("  - Private notes belong to the recording actor.");
    }
    return row;
  });
}

export function formatRunReport(run: ManualRun, catalogue: QaCatalogue, exporter: Provenance, at: string) {
  const count = summarize(run);
  return [
    "# Manual QA execution report", "", "Manually recorded synthetic evidence. Scope is local development QA.", "",
    "- Run ID · " + text(run.id), "- Report time (UTC) · " + text(at),
    "- Application commit/build · Unavailable", "- Catalogue · " + text(run.catalogue),
    "- Started (UTC) · " + text(run.created), "- Last updated (UTC) · " + text(run.updated),
    "- Initial context · " + context(run.initial), "- Exporting context · " + context(exporter), "",
    "## Summary", "",
    "- Selected cases · " + count.selected, "- Pass · " + count.pass, "- Fail · " + count.fail,
    "- Blocked · " + count.blocked, "- Not run · " + count["not-run"], "- Recorded progress · " + count.recorded + "/" + count.selected, "",
    "## Test cases", "",
    ...catalogue.cases.filter(entry => run.cases.includes(entry.id)).flatMap(entry => [
      "### " + entry.id + " — " + text(entry.title), "", "- Latest outcome · " + outcomeLabel[lastAttempt(run, entry.id)?.outcome ?? "not-run"],
      "- Documented runtime · " + text(entry.runtime), "- Known limitations · " + text(entry.limitations),
      ...lines(run.attempts[entry.id] ?? [], exporter.actor), ""
    ]),
    "## Journeys", "",
    ...catalogue.journeys.filter(entry => run.journeys.includes(entry.id)).flatMap(entry => {
      const progress = journeyProgress(run, entry);
      return ["### " + entry.id + " — " + text(entry.title), "",
        "- Recorded stages · " + progress.recorded + "/" + entry.stages.length,
        "- Completion · " + (progress.complete ? "All required stages manually passed" : "Incomplete · " + progress.passed + " stages passed"),
        "- Known limitations · " + text(entry.limitations), "",
        ...entry.stages.flatMap((stage, index) => [
          "#### " + text(stage.title), "", ...lines(run.attempts[stageKey(entry.id, index)] ?? [], exporter.actor), ""
        ])];
    }),
    "## Evidence scope", "",
    "Case and stage outcomes are manual observations. Automated coverage references live in the QA catalogue.",
    "Review this file before sharing. Free-text redaction covers known patterns and cannot identify every confidential value.", ""
  ].join("\n");
}

export function downloadRunReport(run: ManualRun, report: string) {
  const url = URL.createObjectURL(new Blob([report], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "qa-run-" + run.id + ".md";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
