import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const current = readFileSync(new URL("../dist/review/Pilot.template.json", import.meta.url), "utf8").trimEnd();
const accepted = readFileSync(new URL("../review.template.json", import.meta.url), "utf8").trimEnd();
assert.equal(current.replaceAll("\r\n", "\n"), accepted.replaceAll("\r\n", "\n"),
  "Update the reviewed artifact from dist/review/Pilot.template.json and inspect its diff");
console.log("Review template matches offline synthesis");
