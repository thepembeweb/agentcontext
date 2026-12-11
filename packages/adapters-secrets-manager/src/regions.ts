export const secretManagerRegions = ["eu-west-1", "us-east-1", "us-west-2"] as const;
export const supportsSecretManagerRegion = (region: string) => secretManagerRegions.some(supported => supported === region);
