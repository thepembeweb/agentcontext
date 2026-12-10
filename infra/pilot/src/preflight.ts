import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parsePilotConfig, roles } from "./config";

function requireCheck(passed: boolean, name: string): asserts passed {
  if (!passed) throw new Error(`Pilot preflight failed: ${name}`);
}

function main() {
  const path = process.argv[2];
  if (!path) throw new Error("Specify the owner-approved configuration file");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("Could not read the pilot JSON configuration"); }
  const config = parsePilotConfig(raw);
  const { approval, account, region, network } = config;
  requireCheck(approval.mode === "approved", "recorded owner approval");
  function aws<T>(service: string, operation: string, ...args: string[]): T {
    try {
      const response = execFileSync("aws", [service, operation, ...args, "--region", region, "--output", "json", "--no-cli-pager"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
      return JSON.parse(response) as T;
    } catch { throw new Error(`Pilot preflight could not verify ${service} ${operation}`); }
  }
  const identity = aws<{ Account: string; Arn: string }>("sts", "get-caller-identity");
  const role = approval.deploymentRoleArn.split("/").at(-1);
  requireCheck(identity.Account === account && identity.Arn.startsWith(`arn:aws:sts::${account}:assumed-role/${role}/`),
    "approved account and assumed deployment role");
  const zonal = aws<{ AvailabilityZones: { ZoneName: string }[] }>("ec2", "describe-availability-zones",
    "--filters", "Name=state,Values=available", "Name=zone-type,Values=availability-zone");
  requireCheck(network.zones.every(zone => zonal.AvailabilityZones.some(result => result.ZoneName === zone)), "availability zones");
  const s3 = aws<{ PrefixLists: { PrefixListName: string }[] }>("ec2", "describe-prefix-lists", "--prefix-list-ids", network.s3PrefixList);
  requireCheck(s3.PrefixLists.some(list => list.PrefixListName === `com.amazonaws.${region}.s3`), "regional AWS S3 prefix list");
  const certificate = aws<{ Certificate: { Status: string; SubjectAlternativeNames: string[] } }>(
    "acm", "describe-certificate", "--certificate-arn", network.certificateArn
  ).Certificate;
  const wildcard = "*." + network.apiHost.split(".").slice(1).join(".");
  requireCheck(certificate.Status === "ISSUED" && certificate.SubjectAlternativeNames.some(name => name === network.apiHost || name === wildcard),
    "issued certificate matching API hostname");
  const zone = aws<{ HostedZone: { Name: string; Config: { PrivateZone: boolean } } }>(
    "route53", "get-hosted-zone", "--id", network.privateHostedZoneId
  ).HostedZone;
  requireCheck(zone.Config.PrivateZone && (network.apiHost + ".").endsWith("." + zone.Name), "matching private DNS zone");
  if (network.peerAccount === account) {
    const peer = aws<{ Vpcs: { CidrBlockAssociationSet: { CidrBlock: string; CidrBlockState: { State: string } }[]; State: string }[] }>(
      "ec2", "describe-vpcs", "--vpc-ids", network.peerVpcId
    ).Vpcs[0];
    requireCheck(peer?.State === "available" && peer.CidrBlockAssociationSet.some(association =>
      association.CidrBlock === network.peerCidr && association.CidrBlockState.State === "associated"), "available peer VPC and CIDR");
  }
  const bootstrap = [...Object.values(config.mongo.identities)];
  if (config.provider.kind === "mongodb") bootstrap.push(...config.provider.keys, config.provider.receiptKey);
  for (const ref of bootstrap) {
    const secret = aws<{ KmsKeyId?: string; DeletedDate?: string }>("secretsmanager", "describe-secret", "--secret-id", ref.arn);
    requireCheck(!secret.KmsKeyId && !secret.DeletedDate, "active bootstrap secret using the managed service key");
    const data = aws<{ Versions: { VersionId: string }[] }>("secretsmanager", "list-secret-version-ids",
      "--secret-id", ref.arn, "--include-deprecated");
    requireCheck(data.Versions.some(version => version.VersionId === ref.version), "pinned bootstrap secret version");
  }
  if (config.provider.kind === "aws-secrets-manager" && config.provider.kmsKeyArn) {
    const key = aws<{ KeyMetadata: { KeyState: string; KeyUsage: string; KeyManager: string } }>(
      "kms", "describe-key", "--key-id", config.provider.kmsKeyArn
    ).KeyMetadata;
    requireCheck(key.KeyState === "Enabled" && key.KeyUsage === "ENCRYPT_DECRYPT" && key.KeyManager === "CUSTOMER", "optional provider CMK");
  }
  for (const role of roles) {
    const image = config.workloads[role].image;
    const [repositoryName = "", imageDigest = ""] = image.slice(image.indexOf("/") + 1).split("@");
    const images = aws<{ imageDetails: { imageDigest: string }[] }>(
      "ecr", "describe-images", "--repository-name", repositoryName, "--image-ids", "imageDigest=" + imageDigest
    );
    requireCheck(images.imageDetails.some(entry => entry.imageDigest === imageDigest), `pinned ${role} image`);
  }
  console.log("AWS metadata preflight passed. Record peer routing, image provenance, MongoDB migration and IAM test evidence separately.");
}

main();
