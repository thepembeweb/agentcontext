import { expect, it } from "vitest";
import { AuthoringChangeDto, AuthoringReplyDto, AuthoringStartDto } from "./skill-authoring";

it("limits authoring data and keeps model and caller outside ownership and publication fields", () => {
  const start = { profileId: "agent", versionId: "version-1", generation: 1, base: null };
  expect(AuthoringStartDto.safeParse({ ...start, ownerId: "another" }).success).toBe(false);
  const command = { kind: "answer", field: "objective", text: "Review evidence" };
  expect(AuthoringChangeDto.safeParse({ revision: 0, command }).success).toBe(true);
  expect(AuthoringChangeDto.safeParse({ revision: 0, command: { ...command, text: "x".repeat(1201) } }).success).toBe(
    false
  );
  expect(
    AuthoringChangeDto.safeParse({ revision: 0, command: { kind: "publish", scope: "organisation" } }).success
  ).toBe(false);
  const draft = {
    kind: "draft",
    content: { name: "Review", description: "Demo", instructions: "Read evidence." },
    tools: []
  };
  expect(AuthoringReplyDto.safeParse(draft).success).toBe(true);
  for (const extra of [{ scope: "workspace" }, { expectedVersion: 4 }, { outputSchema: { id: "other", version: 1 } }])
    expect(AuthoringReplyDto.safeParse({ ...draft, ...extra }).success).toBe(false);
});
