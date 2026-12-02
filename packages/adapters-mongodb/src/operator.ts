import { MongoInfrastructure, type MongoSettings } from "./connection";
import { applyMigrations, createIndexes, migrationStatus, validateRecords, verifyIndexes, verifyFoundation } from "./migrations";
import { classify, fail } from "./errors";

async function main() {
  const command = process.argv[2];
  const env = process.env;
  const runtime = await MongoInfrastructure.open({ uri: env.MONGODB_URI ?? "", database: env.MONGODB_DATABASE ?? "",
    environment: env.MONGODB_ENVIRONMENT as MongoSettings["environment"] });
  try {
    if (command === "status") console.log(JSON.stringify(await migrationStatus(runtime.db) ?? { outcome: "pending" }));
    else if (command === "apply") await applyMigrations(runtime,{ now: () => new Date() });
    else if (command === "verify-indexes") await verifyIndexes(runtime.db);
    else if (command === "create-indexes") await createIndexes(runtime.db);
    else if (command === "validate") { await verifyFoundation(runtime.db); await validateRecords(runtime.db); }
    else fail("invalid_input");
  } finally { await runtime.close(); }
}
void main().catch(e => { console.error(classify(e).code); process.exitCode = 1; });
