import { ArtifactExactDto, ReportDownloadDto } from "@agentcontext/contracts";
import { chartTable, projectReport, type ReportCell } from "@agentcontext/contracts/report-presentation";
import { reportFilename, reportFiles, type ReportFormat } from "@agentcontext/domain";

const printable = (v: ReportCell) => String(v ?? "Unavailable").replace(/\r\n?|[\u2028\u2029]/gu, "\n");
// Every line of retained text is a CommonMark indented code block. Headings are application literals.
const literal = (s: string) => s.split("\n").map(line => "    " + line).join("\n");
const csvCell = (value: ReportCell) => {
  const s = printable(value);
  const safe = typeof value === "string" && /^(?:[\t\r\n]|[\s\uFEFF]*[=+@\-＝＋－＠])/u.test(s) ? "'" + s : s;
  return '"' + safe.replaceAll('"', '""') + '"';
};
export function serializeReport(raw: unknown, format: ReportFormat) {
  const exact = ArtifactExactDto.parse(raw), v = exact.version, view = projectReport(exact);
  const metadata = { schemaVersion: 1 as const, format, artifactId: v.artifactId, version: v.version, reportType: exact.kind,
    capturedAt: v.createdAt, digest: v.digest, executionMode: v.mode, completeness: v.completeness, observationWindow: view.window };
  const source = exact.provenance.source;
  const identity = source.kind === "lambda-investigation" ? source.executionId : source.scoutId + " v" + source.scoutVersion;
  const fields = [...Object.entries(metadata).filter(([key]) => key !== "observationWindow")
    .map(([key, value]) => [key, String(value)]), ["observationWindow", view.window ? view.window.start + " – " + view.window.end : "Unavailable"],
    ["source", identity], ["profileVersion", exact.provenance.agentProfileVersionId]];
  let text: string;
  if (format === "json") {
    text = JSON.stringify({ ...metadata, provenance: exact.provenance, content: exact.content }, null, 2) + "\n";
  } else {
    const tables = [...view.tables, ...view.charts.map(chartTable)];
    const chartNotes = view.charts.map(c => [c.title, c.description, c.coverage, ...c.evidence].join(" · "));
    const sections = [...view.sections, { heading: "Chart coverage and evidence", items: chartNotes }];
    if (format === "markdown") {
      const blocks = ["# " + view.title, "## Capture", literal(fields.map(row => row.join(" · ")).join("\n"))];
      for (const s of sections) if (s.items.length) blocks.push("## " + s.heading, ...s.items.map(item => literal(printable(item))));
      for (const t of tables) blocks.push("## Dataset", literal(printable(t.title)),
        literal([t.columns, ...t.rows].map(row => row.map(printable).join(" | ")).join("\n")));
      text = blocks.join("\n\n") + "\n";
    } else {
      const rows: ReportCell[][] = [["Dataset", "Row", "Field", "Value"], ...fields.map(([k, value]) => ["Capture", 1, k!, value!])];
      for (const s of sections) s.items.forEach((item, i) => rows.push([s.heading, i + 1, "Text", item]));
      for (const t of tables) t.rows.forEach((row, i) => row.forEach((cell, j) => rows.push([t.title, i + 1, t.columns[j]!, cell])));
      text = rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    }
  }
  return ReportDownloadDto.parse({ artifactId: v.artifactId, version: v.version, schemaVersion: 1, digest: v.digest,
    format, filename: reportFilename(v.artifactId, v.version, format), mime: reportFiles[format].mime, text });
}
