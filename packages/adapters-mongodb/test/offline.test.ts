import { Db, MongoClient } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryResourceGroups,InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import { atlassianBrowserFixtureMongoApp, atlassianBrowserFixtureMongoPort, MongoInfrastructure, pilotMongoSettings, settings,
  type MongoSettings } from "../src/connection";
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

describe("MongoDB connection admission", () => {
  const fixtureUri = (port: number) => `mongodb://127.0.0.1:${port}/?replicaSet=acrs&directConnection=true`;
  const legacyFixture = {
    uri: fixtureUri(27171), database: "ac_m611a_test_registry", environment: "test"
  } satisfies MongoSettings;
  const browserFixture = {
    uri: fixtureUri(atlassianBrowserFixtureMongoPort), appName: atlassianBrowserFixtureMongoApp,
    database: "ac_m611a_test_" + "a".repeat(32), environment: "test"
  } satisfies MongoSettings;

  beforeEach(() => {
    // Use the driver's URI parsing and the real admission checks without opening a socket.
    vi.spyOn(MongoClient.prototype, "connect").mockImplementation(async function(this: MongoClient) { return this; });
    vi.spyOn(Db.prototype, "command").mockResolvedValue({
      setName: "acrs", isWritablePrimary: true, logicalSessionTimeoutMinutes: 30, maxWireVersion: 17
    });
    vi.spyOn(MongoInfrastructure.prototype, "transaction").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("rejects pilot TLS when global certificate verification is disabled", async () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const config = pilotMongoSettings({ MONGODB_URI: "mongodb://127.0.0.1:1/?tls=true", MONGODB_DATABASE: "pilot" });
    await expect(MongoInfrastructure.open(config)).rejects.toMatchObject({ code: "invalid_input" });
    expect(MongoClient.prototype.connect).not.toHaveBeenCalled();
  });

  it("admits a verified TLS replica configuration as production", async () => {
    const config = pilotMongoSettings({ MONGODB_URI: "mongodb://127.0.0.1:1/?tls=true", MONGODB_DATABASE: "pilot" });
    const runtime = await MongoInfrastructure.open(config);
    try {
      expect(runtime.environment).toBe("production");
      expect(MongoClient.prototype.connect).toHaveBeenCalledOnce();
      expect(runtime.isCredentialFixture()).toBe(false);
    } finally { await runtime.close(); }
  });

  it("still rejects a standalone topology when pilot TLS is configured", async () => {
    vi.mocked(Db.prototype.command).mockResolvedValueOnce({ isWritablePrimary: true, maxWireVersion: 17 });
    const config = pilotMongoSettings({ MONGODB_URI: "mongodb://127.0.0.1:1/?tls=true", MONGODB_DATABASE: "pilot" });
    await expect(MongoInfrastructure.open(config)).rejects.toMatchObject({ code: "unsupported_topology" });
  });

  it("keeps ordinary production connections outside the fixture path and preserves their existing TLS settings", async () => {
    const runtime = await MongoInfrastructure.open({ ...browserFixture, environment: "production" });
    try {
      expect(runtime.environment).toBe("production");
      expect(MongoClient.prototype.connect).toHaveBeenCalledOnce();
      expect(runtime.isCredentialFixture()).toBe(false);
    } finally { await runtime.close(); }
  });

  describe("credential fixture isolation", () => {
    it("recognizes both fixture replicas and shares only an identical valid URI", async () => {
      const legacy = await MongoInfrastructure.open(legacyFixture);
      const browser = await MongoInfrastructure.open(browserFixture);
      const browserGrantRegistry = await MongoInfrastructure.open({ ...browserFixture, database: "ac_m611a_test_" + "b".repeat(32) });
      try {
        expect(legacy.isCredentialFixture()).toBe(true);
        expect(browser.isCredentialFixture()).toBe(true);
        expect(browser.sharesCredentialFixture(browserGrantRegistry)).toBe(true);
        expect(legacy.sharesCredentialFixture(browser)).toBe(false);
        expect(browser.sharesCredentialFixture(legacy)).toBe(false);
      } finally { await Promise.all([legacy.close(), browser.close(), browserGrantRegistry.close()]); }
    });

    it.each([
      ["another port", { uri: fixtureUri(atlassianBrowserFixtureMongoPort + 1) }],
      ["a different application", { appName: "agentcontext" }],
      ["an invalid fixture database name", { database: "ac_m611a_test_registry" }]
    ] as const)("rejects the browser fixture identity with %s", async (_reason, overrides) => {
      const runtime = await MongoInfrastructure.open({ ...browserFixture, ...overrides });
      try { expect(runtime.isCredentialFixture()).toBe(false); }
      finally { await runtime.close(); }
    });
  });
});
