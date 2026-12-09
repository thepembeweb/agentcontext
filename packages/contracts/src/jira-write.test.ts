import { describe, expect, it } from "vitest";
import { jiraTaskCreationOAuthProfile } from "./atlassian-onboarding";
import { IndependentJiraTaskPreparationDto } from "./jira-write";

const target = {
  binding: { id: "jira-connector", enrollmentId: "enrollment", setupRevision: 1, accessRevision: 2,
    configurationRevision: 1, grantGeneration: "1".repeat(64), credentialId: "2".repeat(64),
    credentialVersion: "3".repeat(64), accountId: "account", cloudId: "site", product: "jira" },
  profile: jiraTaskCreationOAuthProfile, projectId: "123", configurationId: "application", organisationPolicyRevision: 1
};

describe("Independent Jira Task preparation", () => {
  it("returns the exact sanitized target and bounded readiness deadline", () => {
    const readiness = { target, validUntil: 123_000 };
    expect(IndependentJiraTaskPreparationDto.parse(readiness)).toEqual(readiness);
  });

  it("rejects credential material, non-write profiles and malformed pins", () => {
    for (const invalid of [
      { target, validUntil: 123_000, accessToken: "synthetic" },
      { target: { ...target, profile: "jira" }, validUntil: 123_000 },
      { target: { ...target, binding: { ...target.binding, credentialVersion: "old" } }, validUntil: 123_000 },
      { target, validUntil: Infinity }
    ]) expect(IndependentJiraTaskPreparationDto.safeParse(invalid).success).toBe(false);
  });
});
