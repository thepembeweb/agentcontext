import { readFile } from "node:fs/promises";
import { deploymentDigest, deploymentManifest } from "../apps/credential-worker/src/aws-acceptance-deployment.ts";

const [path,...extra] = process.argv.slice(2);
if (!path || extra.length) throw new Error("Expected the approved deployment manifest path");
const manifest = deploymentManifest.parse(JSON.parse(await readFile(path,"utf8")));
console.log(JSON.stringify({ deploymentId: manifest.deploymentId,scopeDigest: manifest.scopeDigest,
  deploymentDigest: deploymentDigest(manifest) }));
