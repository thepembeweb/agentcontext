import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { parsePilotConfig } from "../src/config";
import { createPilotStack } from "../src/stack";

export const reviewConfig = JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8"));
export const fixtureCandidate = "a".repeat(40);
export const fixtureDate = new Date("2026-12-11T12:00:00Z");

export function synthesizeFixture(input: unknown = reviewConfig) {
  const config = parsePilotConfig(input, fixtureDate);
  const outdir = mkdtempSync(join(tmpdir(), "agentcontext-pilot-synth-"));
  try {
    // A library-only synthesis has no context provider or AWS client to perform lookups.
    const app = new App({ outdir, analyticsReporting: false, autoSynth: false });
    const stack = createPilotStack(app, config, fixtureCandidate);
    const assembly = app.synth({ validateOnSynthesis: true });
    assert.deepEqual(assembly.manifest.missing ?? [], [], "Pilot synthesis must need no context lookups");
    const artifact = assembly.getStackArtifact(stack.artifactId);
    assert.deepEqual(artifact.messages.filter(message => message.level !== "info"), [],
      "Strict pilot synthesis must produce no warnings or errors");
    return Template.fromJSON(artifact.template);
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
