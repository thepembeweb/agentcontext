import type { AgentTemplate } from "./agent-management";
import type { KnowledgeScope, VersionedReference } from "./agent-composition";
import type { LambdaMonitoring } from "./lambda-scout";
import type { ScoutPolicy } from "./scout";
import type { TriggerInput, TriggerSchedule } from "./trigger";

export type TemplateKind = "investigation" | "knowledge" | "monitoring" | "repository";
export interface TemplateInputs {
  name?: string | undefined;
  description?: string | undefined;
  maxOutputTokens?: number | undefined;
  connectorId?: string | undefined;
  repositoryIds?: string[] | undefined;
  resourceIds?: string[] | undefined;
  knowledgeScopes?: KnowledgeScope[] | undefined;
  binding?: Pick<TriggerInput, "agentProfileId" | "agentProfileVersionId" | "selectionRevision" | "consentIds"> | undefined;
  monitoring?: LambdaMonitoring | undefined;
  schedule?: TriggerSchedule | undefined;
  policy?: ScoutPolicy | undefined;
}
type InputField =
  | { key: "name"; type: "string"; maxLength: number }
  | { key: "description"; type: "multiline"; maxLength: number; defaultValue: string }
  | { key: "maxOutputTokens"; type: "integer"; minimum: number; maximum: number; defaultValue: number }
  | { key: "connectorId"; type: "aws-connector" | "github-connector" }
  | { key: "repositoryIds"; type: "github-repositories"; maxItems: number }
  | { key: "resourceIds"; type: "lambda-resources"; maxItems: number }
  | { key: "knowledgeScopes"; type: "knowledge-scopes"; maxItems: number }
  | { key: "binding"; type: "trigger-binding" }
  | { key: "monitoring"; type: "lambda-monitoring" }
  | { key: "schedule"; type: "trigger-schedule" }
  | { key: "policy"; type: "scout-policy" };
export type TemplateField = InputField & { label: string; required: boolean };
export interface TemplateVersion extends AgentTemplate, VersionedReference {
  schemaVersion: 1;
  kind: TemplateKind;
  description: string;
  archetype: VersionedReference;
  optionalSkills: VersionedReference[];
  inputs: TemplateField[];
}
export interface TemplateConfiguration {
  template: VersionedReference;
  generation: number;
  inputs: TemplateInputs;
  optionalTools: VersionedReference[];
  optionalSkills: VersionedReference[];
}
export interface TemplatePublication {
  fromTemplate: TemplateConfiguration;
  profileId: string | null;
  expectedVersionId: string | null;
  expectedRevision: number;
}

/** Append-only registered system definitions. All references leaving the registry are copies. */
export class TemplateRegistry {
  private readonly versions = new Map<string, TemplateVersion>();
  constructor(definitions: readonly TemplateVersion[], validate: (v: TemplateVersion) => TemplateVersion) {
    if (definitions.length > 32) throw new Error("Template library capacity exceeded");
    for (const raw of definitions) {
      const version = validate(raw);
      const key = JSON.stringify([version.id, version.version]);
      if (this.versions.has(key)) throw new Error("Duplicate template version");
      this.versions.set(key, structuredClone(version));
    }
  }
  list() { return structuredClone([...this.versions.values()]); }
  exact(ref: VersionedReference) {
    const version = this.versions.get(JSON.stringify([ref.id, ref.version]));
    return version ? structuredClone(version) : null;
  }
}
