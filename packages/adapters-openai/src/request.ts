import { createHash } from "node:crypto";
import type { ResponseCreateParamsNonStreaming, ResponseInput } from "openai/resources/responses/responses";
import type { ProviderModelRequest, VersionedReference } from "@agentcontext/domain";
import type { ModelSchemaRegistry } from "@agentcontext/ports";
import { capabilities, profile } from "./catalog";
import { project } from "./schema";

export function functionName(ref: VersionedReference): string {
  // Hash the exact tuple, including the original punctuation and version. Detect collisions at registration.
  const digest = createHash("sha256").update(JSON.stringify([ref.id, ref.version])).digest("base64url");
  return ref.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 19) + "_" + digest;
}

export function translate(req: ProviderModelRequest, schemas: ModelSchemaRegistry): {
  body: ResponseCreateParamsNonStreaming;
  names: Map<string, VersionedReference>;
  output: ReturnType<typeof project> | undefined;
} {
  const { model, messages } = req;
  const cap = capabilities(model.providerId, model.modelId);
  const reasoning = model.reasoningEffort;
  if (!cap || model.providerConfigurationVersion !== profile.version || model.maxOutputTokens > cap.maxOutputTokens ||
      req.maxOutputTokens > model.maxOutputTokens || req.maxOutputTokens < 16 ||
      (reasoning && (!cap.reasoningEfforts.includes(reasoning) || model.generation?.temperature !== undefined ||
        model.generation?.topP !== undefined || req.tools.length || messages.some(m => m.role === "tool")))) {
    throw new Error("Unsupported OpenAI configuration");
  }
  const names = new Map<string, VersionedReference>();
  const tools = req.tools.map(def => {
    const name = functionName(def.tool);
    if (names.has(name)) throw new Error("Duplicate OpenAI function name");
    names.set(name, def.tool);
    const parameters = project(schemas.resolve(def.inputSchema), true);
    return { type: "function" as const, name, description: def.description, parameters: parameters.schema, strict: parameters.strict };
  });
  const input: ResponseInput = [];
  for (const message of messages) {
    if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.toolCallId, output: JSON.stringify(message.value) });
    } else if ("toolCalls" in message) {
      if (message.text) input.push({ role: "assistant", content: message.text, phase: "commentary" });
      for (const call of message.toolCalls) input.push({ type: "function_call", name: functionName(call.tool),
        arguments: JSON.stringify(call.arguments), call_id: call.id });
    } else {
      input.push({ role: message.role === "system" ? "developer" : message.role, content: message.text });
    }
  }
  const output = model.outputSchema && project(schemas.resolve(model.outputSchema), false);
  const body: ResponseCreateParamsNonStreaming = { model: model.modelId, input, store: false, stream: false,
    truncation: "disabled", service_tier: "default", max_output_tokens: req.maxOutputTokens,
    reasoning: { effort: reasoning ?? "none" }, tools,
    ...(model.generation?.temperature !== undefined && { temperature: model.generation.temperature }),
    ...(model.generation?.topP !== undefined && { top_p: model.generation.topP }),
    ...(output && model.outputSchema && { text: { format: { type: "json_schema", name: functionName(model.outputSchema),
      schema: output.schema, strict: true } } })
  };
  return { body, names, output };
}
