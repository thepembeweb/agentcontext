import { z } from "zod";
import { ignoreOverride, zodToJsonSchema } from "zod-to-json-schema";
import type { ModelSchema } from "@agentcontext/ports";

const reject = (): never => { throw new Error("Unsupported OpenAI schema projection"); };
export const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const supported = new Set(["type", "enum", "const", "pattern", "format", "minimum", "maximum", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "items", "minItems", "maxItems", "properties", "required", "additionalProperties",
  "anyOf", "description"]);
const stringChecks = new Set(["min", "max", "length", "regex", "datetime", "uuid", "trim"]);
const numberChecks = new Set(["min", "max", "int", "finite", "multipleOf"]);
const zodTypes = new Set(["ZodObject", "ZodNumber", "ZodBoolean", "ZodString", "ZodArray", "ZodEnum", "ZodLiteral",
  "ZodOptional", "ZodNullable", "ZodNull", "ZodUnion", "ZodDiscriminatedUnion", "ZodEffects"]);

/** Compile only a trusted registry validator. Executable refinements remain mandatory at the gateway. */
export function project(validator: ModelSchema | null, tool: boolean) {
  if (!(validator instanceof z.ZodType)) return reject();
  const json = zodToJsonSchema(validator, { $refStrategy: "none", applyRegexFlags: true,
    override(def) {
      const node = def as z.ZodTypeDef & {
        typeName: string; effect?: { type: string }; unknownKeys?: string; coerce?: boolean;
        checks?: readonly { kind: string }[]
      };
      const checks = node.typeName === "ZodString" ? stringChecks : numberChecks;
      if (node.coerce || node.checks?.some(check => !checks.has(check.kind)) || !zodTypes.has(node.typeName) || (node.effect && node.effect.type !== "refinement") ||
          node.unknownKeys === "passthrough") reject();
      return ignoreOverride;
    }
  });
  const { $schema: _dialect, ...schema } = json;
  let count = 0, enums = 0, optional = false;
  function check(node: unknown, depth: number) {
    if (!record(node) || depth > 9 || (!node.type && !node.anyOf && !node.const && !node.enum)) return reject();
    // Zod counts UTF-16 units. Provider string length keywords are not equivalent.
    delete node.minLength;
    delete node.maxLength;
    if (Object.keys(node).some(k => !supported.has(k))) reject();
    if (node.format && node.format !== "date-time" && node.format !== "uuid") reject();
    if (Array.isArray(node.enum)) {
      enums += node.enum.length;
      if (node.enum.length > 250 && JSON.stringify(node.enum).length > 15000) reject();
    }
    if (node.type === "object") {
      if (!record(node.properties) || node.additionalProperties !== false) return reject();
      const keys = Object.keys(node.properties);
      count += keys.length;
      if (keys.length !== (Array.isArray(node.required) ? node.required.length : 0)) optional = true;
      Object.values(node.properties).forEach(child => check(child, depth + 1));
    }
    if (node.items) check(node.items, depth + 1);
    if (Array.isArray(node.anyOf)) node.anyOf.forEach(child => check(child, depth + 1));
  }
  check(schema, 1);
  if (count > 4999 || enums > 1000 || JSON.stringify(schema).length > 100_000 || (!tool && optional)) reject();
  const wrapped = !("type" in schema && schema.type === "object");
  if (tool && wrapped) reject();
  return { strict: !optional, wrapped, schema: wrapped ? { type: "object", properties: { value: schema },
    required: ["value"], additionalProperties: false } : schema };
}
