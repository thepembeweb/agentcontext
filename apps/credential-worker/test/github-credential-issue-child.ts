import { openChild } from "./fixture";

process.once("message",async (input: { database: string; attemptId: string }) => {
  const runtime = await openChild(input.database);
  try {
    const attempts = runtime.db.collection("exec_attempts");
    const filter = { "value.attemptId": input.attemptId };
    process.send?.({ attempts: await attempts.countDocuments(filter),issues: await attempts.countDocuments({ ...filter,issuedAt: { $ne: null } }) });
  } finally {
    await runtime.close();
    process.disconnect();
  }
});
