import type { ClientInferRequest, ClientInferResponses } from "@agentcontext/rest-core";
import type { SchemaTransformerSync } from "@agentcontext/rest-open-api";
import { expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { apiContract, CreateGrantInput, GrantResponse } from "./index";
import { openApiDocument } from "./openapi";
import { OffsetTimestampDto, TimestampDto } from "./timestamp";

type Bound = { path: string; min: number; max: number };
type OpenApiSchema = NonNullable<ReturnType<SchemaTransformerSync>>;
type OpenApiNode = NonNullable<OpenApiSchema["items"]>;

function collectRuntimeArrays(schema: unknown, path: string, bounds: Bound[]): void {
  if (schema instanceof z.ZodArray) {
    let min = 0;
    let max = Infinity;
    for (const check of schema.def.checks ?? []) {
      if (check instanceof z.core.$ZodCheckMinLength) min = Math.max(min, check._zod.def.minimum);
      if (check instanceof z.core.$ZodCheckMaxLength) max = Math.min(max, check._zod.def.maximum);
      if (check instanceof z.core.$ZodCheckLengthEquals) {
        min = Math.max(min, check._zod.def.length);
        max = Math.min(max, check._zod.def.length);
      }
    }
    bounds.push({ path, min, max });
    collectRuntimeArrays(schema.element, path + "[]", bounds);
  } else if (schema instanceof z.ZodObject) {
    for (const [key, value] of Object.entries(schema.shape)) {
      collectRuntimeArrays(value, path + "." + key, bounds);
    }
    collectRuntimeArrays(schema.def.catchall, path + ".*", bounds);
  } else if (schema instanceof z.ZodUnion) {
    for (const variant of schema.options) collectRuntimeArrays(variant, path, bounds);
  } else if (schema instanceof z.ZodIntersection) {
    collectRuntimeArrays(schema.def.left, path, bounds);
    collectRuntimeArrays(schema.def.right, path, bounds);
  } else if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault ||
      schema instanceof z.ZodPrefault || schema instanceof z.ZodReadonly || schema instanceof z.ZodCatch) {
    collectRuntimeArrays(schema.def.innerType, path, bounds);
  } else if (schema instanceof z.ZodPipe) {
    collectRuntimeArrays(schema.in, path, bounds);
  } else if (schema instanceof z.ZodRecord) {
    collectRuntimeArrays(schema.def.valueType, path + ".*", bounds);
  } else if (schema instanceof z.ZodLazy || schema instanceof z.ZodTuple) {
    throw new Error("Extend the request-array audit for " + schema.type + " at " + path);
  }
}

function collectDocumentedArrays(schema: OpenApiNode | undefined, path: string, bounds: Bound[]): void {
  if (!schema) return;
  if ("$ref" in schema) {
    const name = schema.$ref.split("/").at(-1);
    const reference = name && openApiDocument.components?.schemas?.[name];
    if (!reference) throw new Error("Missing OpenAPI schema at " + path);
    collectDocumentedArrays(reference, path, bounds);
    return;
  }
  if (schema.type === "array") {
    bounds.push({ path, min: schema.minItems ?? 0, max: schema.maxItems ?? Infinity });
    collectDocumentedArrays(schema.items, path + "[]", bounds);
  }
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    collectDocumentedArrays(value, path + "." + key, bounds);
  }
  for (const variant of [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])]) {
    collectDocumentedArrays(variant, path, bounds);
  }
  if (typeof schema.additionalProperties === "object") {
    collectDocumentedArrays(schema.additionalProperties, path + ".*", bounds);
  }
}

it("documents the finite runtime bounds of all 103 public request arrays", () => {
  const runtime: Bound[] = [];
  const documented: Bound[] = [];
  const method = { GET: "get", POST: "post", PUT: "put", PATCH: "patch", DELETE: "delete" } as const;
  for (const [id, route] of Object.entries(apiContract)) {
    const path = route.path.replaceAll(/:([^/]+)/gu, "{$1}");
    const operation = openApiDocument.paths[path]?.[method[route.method]];
    expect(operation?.operationId).toBe(id);
    if (!operation) throw new Error("Missing OpenAPI operation " + id);
    collectRuntimeArrays("body" in route ? route.body : undefined, id + ".body", runtime);
    collectRuntimeArrays("query" in route ? route.query : undefined, id + ".query", runtime);
    collectRuntimeArrays("pathParams" in route ? route.pathParams : undefined, id + ".path", runtime);
    collectRuntimeArrays("headers" in route ? route.headers : undefined, id + ".header", runtime);

    const body = operation.requestBody;
    if (body && !("$ref" in body)) {
      for (const contentType of Object.keys(body.content)) {
        collectDocumentedArrays(body.content[contentType]?.schema, id + ".body", documented);
      }
    }
    for (const parameter of operation.parameters ?? []) {
      if ("$ref" in parameter) throw new Error("Unexpected OpenAPI parameter reference in " + id);
      collectDocumentedArrays(parameter.schema, id + "." + parameter.in + "." + parameter.name, documented);
    }
    for (const status of Object.keys(operation.responses)) {
      const response = operation.responses[status];
      if (response && !("$ref" in response)) expect(response.description).toBeTruthy();
    }
  }

  const order = (a: Bound, b: Bound) => a.path.localeCompare(b.path) || a.min - b.min || a.max - b.max;
  expect(runtime).toHaveLength(103);
  expect(runtime.filter(bound => !Number.isFinite(bound.max))).toEqual([]);
  expect(documented.sort(order)).toEqual(runtime.sort(order));
});

it("retains grant body and success response inference through ts-rest", () => {
  type Route = typeof apiContract.createResourceGrant;
  expectTypeOf<ClientInferRequest<Route>["body"]>().toEqualTypeOf<z.input<typeof CreateGrantInput>>();
  expectTypeOf<Extract<ClientInferResponses<Route>, { status: 201 }>["body"]>().toEqualTypeOf<z.output<typeof GrantResponse>>();
});

it("keeps the accepted minute and numeric offset forms for public timestamps", () => {
  expect(TimestampDto.parse("2024-02-29T12:30Z")).toBe("2024-02-29T12:30Z");
  expect(OffsetTimestampDto.parse("2024-02-29T12:30:00+0200")).toBe("2024-02-29T12:30:00+0200");
  expect(TimestampDto.safeParse("2025-02-29T12:30Z").success).toBe(false);
  expect(TimestampDto.safeParse("2024-02-29T12:30+0200").success).toBe(false);
});
