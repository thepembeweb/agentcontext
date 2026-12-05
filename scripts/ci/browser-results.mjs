import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const { stats } = JSON.parse(readFileSync(process.env.REPORT, "utf8"));
const { expected, unexpected, skipped, flaky, duration } = stats;
if (![expected, unexpected, skipped, flaky, duration].every(value => Number.isFinite(value) && value >= 0) ||
    expected + unexpected + skipped + flaky === 0) throw new Error("Invalid or empty browser shard");
const summary = { shard: process.env.SHARD, expected, unexpected, skipped, flaky, duration };
writeFileSync("browser-counts.json", JSON.stringify(summary, null, 2));
appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  "## Browser shard " + summary.shard + "\n\nPassed " + expected + ", failed " + unexpected +
  ", mode-specific skips " + skipped + ", flaky " + flaky + ".\n");
if (unexpected || flaky) process.exitCode = 1;
