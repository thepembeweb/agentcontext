import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

export function pilotBootstrapKeyReader(region: string) {
  const client = new SecretsManagerClient({ region, maxAttempts: 2, ignoreConfiguredEndpointUrls: true });
  return {
    async read({ arn, version }: { arn: string; version: string }, signal?: AbortSignal) {
      const result = await client.send(new GetSecretValueCommand({ SecretId: arn, VersionId: version }), {
        abortSignal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
      });
      const bytes = result.SecretBinary;
      try {
        if (result.ARN !== arn || result.VersionId !== version || bytes?.length !== 32 || result.SecretString !== undefined) {
          throw new Error("Invalid pilot bootstrap key version");
        }
        return Buffer.from(bytes);
      } finally { bytes?.fill(0); }
    },
    close: () => client.destroy()
  };
}
