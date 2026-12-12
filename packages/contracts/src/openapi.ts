import { generateOpenApi, type SchemaTransformerSync } from "@agentcontext/rest-open-api";
import { z } from "zod";
import { apiContract } from "./index";

export const openApiDocument = generateOpenApi(apiContract, {
  info: {
    title: "AgentContext API",
    version: "0.1.0",
    description: "AgentContext workspace, knowledge, governance and agent execution contracts"
  }
}, {
  setOperationId: true,
  operationMapper: operation => ({
    ...operation,
    responses: Object.fromEntries(Object.entries(operation.responses).map(([status, response]) =>
      [status, { description: status, ...response }]))
  }),
  schemaTransformer: ({ schema }) => {
    if (!(schema instanceof z.ZodType)) return null;
    const projected = z.toJSONSchema(schema, {
      target: "openapi-3.0", io: "input", cycles: "throw",
      override({ zodSchema, jsonSchema }) {
        if (zodSchema instanceof z.ZodDiscriminatedUnion) {
          jsonSchema.discriminator = { propertyName: zodSchema.def.discriminator };
        }
        if (jsonSchema.format === "date-time") delete jsonSchema.pattern;
      }
    });
    // Zod shares a return type across dialects. The transformer above emits the OpenAPI 3.0 dialect.
    return projected as NonNullable<ReturnType<SchemaTransformerSync>>;
  }
});
