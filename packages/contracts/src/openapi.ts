import { generateOpenApi } from "@ts-rest/open-api";
import { apiContract } from "./index";

export const openApiDocument = generateOpenApi(apiContract, {
  info: {
    title: "AgentContext API",
    version: "0.1.0",
    description: "AgentContext workspace, knowledge, governance and agent execution contracts"
  }
}, { setOperationId: true });
