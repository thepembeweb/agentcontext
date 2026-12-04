import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";
import { identities, openChild } from "./fixture";

const [database,boundary] = process.argv.slice(2);
if (!database || !["before-admission","before-storage","after-storage","after-commit"].includes(boundary ?? "")) process.exit(2);
const runtime = await openChild(database);
const stop = () => process.exit(73);
const { setup } = await awsSetupService(runtime, storage => ({ ...storage,async writer() {
  if (boundary === "before-storage") stop();
  const writer = await storage.writer();
  return { ...writer,async store(...args) {
    await writer.store(...args);
    if (boundary === "after-storage") stop();
  } };
} }),boundary === "before-admission" ? stop : undefined);
await setup.create(identities(database).actor,awsSetupInput);
if (boundary === "after-commit") stop();
process.exit(3);
