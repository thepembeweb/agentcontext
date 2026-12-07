import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

// Override the OS home only inside the isolated QA CLI subprocess.
const home = process.env.AGENTCONTEXT_QA_TEST_HOME;
if (!home) throw new Error("QA browser tests require a disposable home");
const user = os.userInfo();
os.userInfo = () => ({ ...user, homedir: home });
syncBuiltinESMExports();
