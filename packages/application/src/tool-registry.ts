import { isJiraCreate, jiraCreate } from "@agentcontext/domain";
import type { ProviderWriteAdapter } from "@agentcontext/ports/execution";
import type { ToolDefinition, VersionedReference } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ModelSchemaRegistry } from "@agentcontext/ports";
import type { ExecutableTool, ProtectedKnowledgeTool, ReadToolAdapter } from "@agentcontext/ports/execution";

const key = (ref: VersionedReference) => JSON.stringify([ref.id, ref.version]);
export const sameToolVersion = (a: VersionedReference, b: VersionedReference) => a.id === b.id && a.version === b.version;

export class ToolRegistry {
  private readonly entries = new Map<string, ExecutableTool>();
  private readonly adapters = new Map<string, ReadToolAdapter | ProviderWriteAdapter>();
  private readonly knowledge = new Map<string, ProtectedKnowledgeTool>();
  constructor(entries: readonly ExecutableTool[], adapters: readonly (ReadToolAdapter | ProviderWriteAdapter)[], private readonly schemas: ModelSchemaRegistry,
    knowledge: readonly ProtectedKnowledgeTool[] = []) {
    for (const op of knowledge) {
      if (this.isInternal(op.tool)) throw new Error("Duplicate internal tool registration");
      this.knowledge.set(key(op.tool), op);
    }
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.id)) throw new Error("Duplicate tool adapter");
      this.adapters.set(adapter.id, adapter);
    }
    for (const entry of entries) {
      if (this.isInternal(entry.tool)) throw new Error("Duplicate internal tool registration");
      if (this.entries.has(key(entry.tool))) throw new Error("Duplicate executable tool");
      this.entries.set(key(entry.tool), entry);
    }
  }
  writeObserver(tool: VersionedReference) {
    if (!isJiraCreate(tool)) return null;
    const adapter = this.adapters.get(this.entries.get(key(tool))?.adapterId ?? "");
    return adapter?.kind === "write" && adapter.id === jiraCreate.adapterId && adapter.guarantee === jiraCreate.effect ? adapter : null;
  }
  isInternal(tool: VersionedReference) { return this.knowledge.has(key(tool)); }
  internal(def: ToolDefinition) {
    const op = this.knowledge.get(key(def));
    if (!op || !sameToolVersion(def, op.tool)) return null;
    if (def.status !== "active" || def.sideEffect !== "read-only" || def.connectorRequirement ||
        def.capabilities.length !== 1 || def.capabilities[0] !== "knowledge" ||
        !sameToolVersion(def.inputSchema, op.inputSchema) || !sameToolVersion(def.outputSchema, op.outputSchema)) {
      throw new ToolGatewayError("CAPABILITY_SCOPE");
    }
    return op;
  }
  entry(tool: VersionedReference) {
    const registration = this.entries.get(key(tool));
    if (!registration) throw new ToolGatewayError([...this.entries.values()].some(e => e.tool.id === tool.id)
      ? "UNSUPPORTED_VERSION" : "UNREGISTERED_TOOL");
    return registration;
  }
  resolve(definition: ToolDefinition) {
    if (definition.status !== "active") throw new ToolGatewayError("DISABLED_TOOL");
    const write = definition.sideEffect !== "read-only" || definition.capabilities.includes("external-write");
    if (write && !isJiraCreate(definition)) throw new ToolGatewayError("WRITE_DISABLED");
    const entry = this.entry(definition);
    const adapter = this.adapters.get(entry.adapterId);
    if (!adapter) throw new ToolGatewayError("UNREGISTERED_TOOL");
    if (write || adapter.kind === "write" || isJiraCreate(definition)) {
      if (!isJiraCreate(definition) || definition.sideEffect !== jiraCreate.effect || definition.maxAttempts !== 1 ||
          definition.capabilities.length !== 1 || definition.capabilities[0] !== "external-write" ||
          adapter.kind !== "write" || adapter.guarantee !== jiraCreate.effect || adapter.id !== jiraCreate.adapterId ||
          entry.provider !== jiraCreate.provider || entry.capability !== jiraCreate.capability ||
          !sameToolVersion(entry.inputSchema, jiraCreate.inputSchema) || !sameToolVersion(entry.outputSchema, jiraCreate.outputSchema)) {
        throw new ToolGatewayError("WRITE_DISABLED");
      }
    }
    const required = definition.connectorRequirement;
    if (!required || required.providerId !== entry.provider || required.capabilities.length !== 1 ||
        required.capabilities[0] !== entry.capability || adapter.capability !== entry.capability ||
        definition.capabilities.length !== entry.capabilities.length ||
        !definition.capabilities.every(c => entry.capabilities.includes(c))) throw new ToolGatewayError("CAPABILITY_SCOPE");
    if (!sameToolVersion(entry.inputSchema, definition.inputSchema) || !sameToolVersion(entry.outputSchema, definition.outputSchema)) {
      throw new ToolGatewayError("MISSING_SCHEMA");
    }
    const input = this.schemas.resolve(definition.inputSchema), output = this.schemas.resolve(definition.outputSchema);
    if (!input || !output) throw new ToolGatewayError("MISSING_SCHEMA");
    return { entry, input, output, adapter };
  }
}
