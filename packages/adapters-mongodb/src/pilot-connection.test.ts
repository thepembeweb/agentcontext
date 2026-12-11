import { describe, expect, it } from "vitest";
import { MongoInfrastructure, pilotMongoSettings } from "./connection";

describe("pilot MongoDB admission", () => {
  it("forces production settings and preserves bounded operator timeouts", () => {
    expect(pilotMongoSettings({
      MONGODB_URI: "mongodb://127.0.0.1:1/?tls=true",
      MONGODB_DATABASE: "pilot", MONGODB_ENVIRONMENT: "test",
      MONGODB_CONNECT_MS: "2000", MONGODB_SELECT_MS: "3000", MONGODB_OPERATION_MS: "4000"
    })).toMatchObject({ environment: "production", requireTls: true, connectMS: 2000, selectMS: 3000, operationMS: 4000 });
  });

  it.each(["", "?tls=false", "?tls=true&tlsAllowInvalidCertificates=true", "?tls=true&tlsAllowInvalidHostnames=true", "?tls=true&tlsInsecure=true"])(
    "rejects insecure connection options before attempting a connection (%s)", async query => {
      const config = pilotMongoSettings({ MONGODB_URI: "mongodb://127.0.0.1:1/" + query, MONGODB_DATABASE: "pilot" });
      await expect(MongoInfrastructure.open(config)).rejects.toMatchObject({ code: "invalid_input" });
    }
  );
});
