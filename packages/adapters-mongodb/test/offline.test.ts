import { describe,expect,it } from "vitest";
import { InMemoryResourceGroups,InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import { settings } from "../src/connection";
import { decode } from "../src/schema";
import { conformance } from "./conformance";
import { actor,clock,group,tenant,timestamp } from "./fixtures";

describe("M5 memory conformance",() => conformance(async () => {
  class FixtureStore extends InMemoryPlatformStore {
    seedScope() {
      this.state.workspaces.set(tenant.workspaceId,{ id: tenant.workspaceId,organisationId: tenant.organisationId,
        name: "Workspace",description: "",type: "knowledge",connectorAccessMode: "managed",publicationPolicy: "allow-owner-self-approval",
        status: "active",createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp });
    }
  }
  const store = new FixtureStore();
  store.seedScope();
  const { audit } = store;
  const groups = new InMemoryResourceGroups((event,apply) => store.commitConnectorGovernance(event,clock,apply));
  return { audit,save: (g,e) => groups.save(g,e,() => true),list: async () => groups.list(tenant.workspaceId),close: async () => {} };
}));
it("rejects invalid configuration without revealing the URI",() => {
  const config = { uri: "mongodb://user:private@localhost",environment: "test",database: "admin" };
  expect(() => settings(config)).toThrow(/^invalid_input$/);
  expect(() => settings({ ...config,database: "ac",maxPool: 1,minPool: 2 })).toThrow(/^invalid_input$/);
  expect(() => settings({})).toThrow(/^invalid_input$/);
});
it("rejects future versions, unknown fields and unsafe revisions",() => {
  expect(() => decode("resource_groups",{ ...group,schemaVersion: 2 })).toThrow("unsupported_schema");
  expect(() => decode("resource_groups",{ ...group,schemaVersion: 1,extra: true })).toThrow("invalid_record");
  expect(() => decode("resource_groups",{ ...group,schemaVersion: 1,revision: 2**53 })).toThrow("invalid_record");
});
