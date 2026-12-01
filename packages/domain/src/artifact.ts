import { guardrailLimits } from "./guardrails";
import type { ModelJsonObject } from "./model-gateway";

export const artifactLimits = { artifacts: 64, versions: 16, contentBytes: guardrailLimits.checkpointBytes,
  totalBytes: 8 * 1024 * 1024, provenanceBytes: 128_000, keys: 2048, page: 16 } as const;
export const artifactKinds = ["lambda-investigation", "lambda-scout-summary"] as const;
export const reportFormats = ["json", "markdown", "csv"] as const;
export type ReportFormat = typeof reportFormats[number];
export const reportExportBytes = 512_000;
export const reportFiles = {
  json: { extension: "json", mime: "application/json" },
  markdown: { extension: "md", mime: "text/markdown;charset=utf-8" },
  csv: { extension: "csv", mime: "text/csv;charset=utf-8" }
} as const;
export const artifactIdPattern = /^artifact-[a-f0-9]{64}$/u;
export function reportFilename(id: string, version: number, format: ReportFormat): string | null {
  if (!artifactIdPattern.test(id) || !Number.isSafeInteger(version) || version < 1 || version > artifactLimits.versions ||
      !reportFormats.includes(format)) return null;
  return id + "-v" + version + "." + reportFiles[format].extension;
}
export interface ReportDownload {
  artifactId: string; version: number; format: ReportFormat; schemaVersion: 1; digest: string;
  filename: string; mime: typeof reportFiles[ReportFormat]["mime"]; text: string;
}
export type ArtifactSource =
  | { kind: "lambda-investigation"; executionId: string }
  | { kind: "lambda-scout-summary"; triggerId: string; scoutId: string; scoutVersion: number;
      cadence: "daily" | "weekly"; start: string; end: string };
export type ArtifactScope = { organisationId: string; workspaceId: string; generation: number; ownerId: string };
export interface Artifact extends ArtifactScope {
  id: string; kind: ArtifactSource["kind"]; title: string; latestVersion: number; revision: number;
  status: "active" | "archived"; createdAt: string; updatedAt: string;
}
export interface ArtifactVersion {
  artifactId: string; version: number; parentVersion: number | null; createdAt: string; createdBy: string;
  schema: ArtifactSource["kind"]; schemaVersion: 1; digest: string; size: number;
  mode: "browser-replay" | "simulated-graph"; completeness: string;
}
export interface StoredArtifactVersion extends ArtifactVersion {
  storageRef: string; fingerprint: string; provenance: ModelJsonObject; source: ArtifactSource;
}
