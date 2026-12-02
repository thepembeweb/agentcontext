import { repositories } from "./database";
import { actor,review } from "./fixtures";

// Parent receives only an exit status. No result or receipt crosses this process boundary.
const [database,digest] = process.argv.slice(2);
if (!database || !digest) throw new Error("Missing fixture arguments");
const repo = await repositories(database,"child");
await repo.migrations.confirm(actor,review.plan.id,digest,"original-request");
process.exit(73);
