import {
  ArnFormat, Duration, RemovalPolicy, Stack, aws_iam as iam, aws_s3 as s3
} from "aws-cdk-lib";
import { Construct } from "constructs";
import { type PilotConfig, pilotName } from "./config";
import type { PilotNetwork } from "./network";

export class PilotArtifacts extends Construct {
  readonly bucket: s3.Bucket;
  readonly publish: iam.ManagedPolicy;
  readonly read: iam.ManagedPolicy;
  readonly cleanup: iam.ManagedPolicy;
  private readonly executionPermissions: iam.PolicyStatement[];

  constructor(scope: Construct, config: PilotConfig, network: PilotNetwork) {
    super(scope, "Artifacts");
    this.bucket = new s3.Bucket(this, "Bucket", {
      bucketName: `${pilotName(config)}-${config.account}-artifacts`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED, versioned: true, enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(config.retention.abortMultipartDays) }]
    });
    this.bucket.policy?.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const objectArn = this.bucket.arnForObjects(`${config.deployment}/artifacts/${config.artifactScopeHash}/*`);
    const metadata = new iam.PolicyStatement({
      actions: ["s3:GetBucketPublicAccessBlock", "s3:GetBucketVersioning"], resources: [this.bucket.bucketArn]
    });
    // The adapter addresses the current object at a digest-bound key. Only cleanup supplies an S3 VersionId.
    const read = new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [objectArn] });
    const put = new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [objectArn] });
    const remove = new iam.PolicyStatement({ actions: ["s3:DeleteObjectVersion"], resources: [objectArn] });
    this.executionPermissions = [metadata, read, put];
    this.publish = new iam.ManagedPolicy(this, "Publish", { statements: this.executionPermissions });
    this.read = new iam.ManagedPolicy(this, "Read", { statements: [metadata, read] });
    // Cleanup is an operator operation. ListBucket is needed to distinguish an absent object at HEAD.
    const inventory = new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn] });
    this.cleanup = new iam.ManagedPolicy(this, "Cleanup", { statements: [metadata, read, remove, inventory] });
    network.permitS3(new iam.PolicyStatement({
      principals: [new iam.AnyPrincipal()], actions: ["s3:GetObject"],
      resources: [Stack.of(this).formatArn({
        service: "s3", region: "", account: "", resource: `prod-${config.region}-starport-layer-bucket`, resourceName: "*",
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME
      })]
    }));
  }

  permitExecution(network: PilotNetwork, role: iam.IRole) {
    for (const statement of this.executionPermissions) {
      const transit = iam.PolicyStatement.fromJson(statement.toStatementJson());
      transit.addAnyPrincipal();
      transit.addCondition("ArnEquals", { "aws:PrincipalArn": role.roleArn });
      network.permitS3(transit);
    }
  }
}
