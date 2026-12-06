import { acceptancePlan, describePlan, readAcceptanceFile, verifyEvidence } from "./aws-acceptance-plan";

async function run() {
  const [mode,planPath,evidencePath,...extra] = process.argv.slice(2);
  if (!planPath || extra.length) throw new Error();
  const plan = acceptancePlan.parse(await readAcceptanceFile(planPath));
  if (mode === "plan" && !evidencePath) return describePlan(plan);
  if (mode === "verify" && evidencePath) return verifyEvidence(await readAcceptanceFile(evidencePath),plan);
  throw new Error();
}

void run().then(result => { console.log(JSON.stringify(result,null,2)); }).catch(() => {
  console.error("AWS acceptance input or mode rejected");
  process.exitCode = 1;
});
