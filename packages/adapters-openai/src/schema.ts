import { z } from "zod";
import { trimModelSearchQuery } from "@agentcontext/contracts/model-gateway";
import type { ModelSchema } from "@agentcontext/ports";

const reject = (): never => { throw new Error("Unsupported OpenAI schema projection"); };
export const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const supported = new Set(["type", "enum", "const", "pattern", "format", "minimum", "maximum", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "items", "minItems", "maxItems", "properties", "required", "additionalProperties",
  "anyOf", "description"]);
const schemaTypes = new Set(["object", "number", "boolean", "string", "array", "enum", "literal", "optional", "nullable", "null", "union"]);
const checks = new Set(["min_length", "max_length", "length_equals", "string_format", "greater_than", "less_than", "number_format",
  "multiple_of", "custom"]);
const stringFormats = new Set(["regex", "datetime", "uuid", "guid"]);

/** Compile only a trusted registry validator. Executable refinements remain mandatory at the gateway. */
export function project(validator: ModelSchema | null, tool: boolean): {
  strict: boolean; wrapped: boolean; schema: z.core.JSONSchema.JSONSchema;
} {
  if (!(validator instanceof z.ZodType)) return reject();
  const { $schema: _dialect, ...schema } = z.toJSONSchema(validator, { target: "draft-07", cycles: "throw",
    override({ zodSchema, jsonSchema }) {
      const def = zodSchema._zod.def;
      if (!schemaTypes.has(def.type) || ("coerce" in def && def.coerce)) reject();
      for (const check of def.checks ?? []) {
        const checkDef = check._zod.def;
        if (check instanceof z.core.$ZodCheckOverwrite && check._zod.def.tx === trimModelSearchQuery) continue;
        if (!checks.has(checkDef.check) ||
            (checkDef.check === "string_format" && "format" in checkDef && !stringFormats.has(String(checkDef.format)))) reject();
      }
      if (zodSchema instanceof z.ZodDiscriminatedUnion && jsonSchema.oneOf) {
        jsonSchema.anyOf = jsonSchema.oneOf;
        delete jsonSchema.oneOf;
      }
    }
  });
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
