import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { composeGitHubCredentialWorkload } from "../src/github/onboarding";
import { clock,openChild,testProvider } from "./fixture";

const [request] = await once(process,"message");
const runtime = await openChild(request.database);
try {
  const worker = await composeGitHubCredentialWorkload(runtime,clock,{ next: () => randomUUID() },{
    ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test",
    CREDENTIAL_RECEIPT_KEY: request.receiptKey
  },request.configuration,async () => { throw Error("revocation should not request the App key"); },
  async () => { throw Error("revocation should not contact GitHub"); });
  const management = await worker.authenticate(request.session);
  await management.revokeCredential(request.candidate,1);
} finally {
  await runtime.close();
  process.disconnect?.();
}
