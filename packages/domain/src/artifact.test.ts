import { expect, it } from "vitest";
import { artifactLimits, reportFilename } from "./artifact";

it("derives a download filename from a bounded immutable version and internal ID", () => {
  const id = "artifact-" + "a".repeat(64);
  expect(reportFilename(id, 2, "markdown")).toBe(id + "-v2.md");
  for (const bad of ["../" + id, id + "\r\n", id + ".html", "a".repeat(1000)]) expect(reportFilename(bad, 1, "csv")).toBeNull();
  for (const bad of [0, -1, 0.5, Infinity, artifactLimits.versions + 1]) expect(reportFilename(id, bad, "json")).toBeNull();
});
