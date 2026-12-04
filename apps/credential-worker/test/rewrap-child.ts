import { loadKeyring,mongoKeyMaintenance } from "@agentcontext/adapters-mongodb/secrets";
import { mongoReference,versionReference } from "@agentcontext/credential-management";
import { mountSettings } from "../src/provider";
import { identities,openChild } from "./fixture";

const [database] = process.argv.slice(2);
if (!database) throw Error("Missing test namespace");
const runtime = await openChild(database);
try {
  const ref = mongoReference.parse(versionReference(identities(database).binding,"first","mongodb"));
  const keys = await loadKeyring(mountSettings(process.env));
  await mongoKeyMaintenance(runtime.db,"test",keys).rewrap({ ref,from: "fixture-v1",to: "fixture-v2",revision: 1 });
  process.send?.("updated");
  await new Promise<never>(() => {});
} finally { await runtime.close(); }
