import { expect, test } from "@playwright/test";
import { checkedDatasetInput } from "../src/dataset-editor";
import { pointerKey } from "../src/execution-evidence";

test("submit checks the entire unchanged case against current anchor, source, citation and versioned tool bindings", () => {
  const source = {
    workspaceId: "knowledge",
    collectionId: "guides",
    documentId: "guide",
    revisionId: "r1",
    chunkId: "c1"
  };
  const tool = { id: "read", version: 1 };
  const valid: NonNullable<Parameters<typeof checkedDatasetInput>[1]> = {
    tools: [tool],
    anchors: new Map([
      [
        "anchor",
        { scopes: [{ type: "collection", workspaceId: "knowledge", collectionId: "guides" }], citations: [source] }
      ]
    ]),
    exact: new Map([[pointerKey(source), { ...source, headingPath: [], excerpt: "Reviewed", provenance: [] }]])
  };
  const draft: Parameters<typeof checkedDatasetInput>[0] = {
    name: "Guide review",
    description: "Unsaved description",
    cases: [
      {
        id: "a",
        name: "First",
        referenceExecutionId: "anchor",
        referenceAnswer: null,
        harmonicMetrics: [],
        assertions: [{ id: "terminal", required: true, rule: { kind: "terminal", status: "succeeded" } }]
      },
      {
        id: "b",
        name: "Second",
        referenceExecutionId: "anchor",
        referenceAnswer: null,
        expectedSources: [source],
        harmonicMetrics: [],
        assertions: [
          { id: "ordered", required: true, rule: { kind: "ordered", tools: [tool] } },
          { id: "citation", required: true, rule: { kind: "citation", revisionId: "r1", source } }
        ]
      }
    ]
  };
  const original = structuredClone(draft);
  expect(checkedDatasetInput(draft, valid)).toEqual(draft);
  expect(checkedDatasetInput(draft, { ...valid, anchors: new Map() })).toBeNull();
  expect(checkedDatasetInput(draft, { ...valid, exact: new Map() })).toBeNull();
  expect(checkedDatasetInput(draft, { ...valid, tools: [{ ...tool, version: 2 }] })).toBeNull();
  expect(
    checkedDatasetInput(draft, { ...valid, anchors: new Map([["anchor", { scopes: [], citations: [source] }]]) })
  ).toBeNull();
  const wrongChunk = { ...source, chunkId: "different" };
  draft.cases[1]!.assertions[1]!.rule = { kind: "citation", revisionId: "r1", source: wrongChunk };
  expect(checkedDatasetInput(draft, valid)).toBeNull();
  draft.cases[1]!.assertions[1]!.rule = { kind: "citation", revisionId: "r1", source };
  expect(draft).toEqual(original);
  expect(checkedDatasetInput(draft, valid)).toEqual(original);
});
