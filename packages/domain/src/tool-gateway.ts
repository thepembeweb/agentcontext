import { GraphExecutionError } from "./execution";
import type { ToolAttemptOutcome } from "./tool-invocation";

export type ToolRejection =
  | "UNKNOWN_TOOL" | "UNREGISTERED_TOOL" | "UNSUPPORTED_VERSION" | "DISABLED_TOOL" | "UNPINNED_TOOL"
  | "MISSING_SCHEMA" | "INVALID_ARGUMENTS" | "TOOL_PERMISSION" | "CONNECTOR_PERMISSION" | "CONNECTOR_MODE"
  | "ORGANISATION_POLICY" | "SHARE_UNAVAILABLE" | "RESOURCE_SCOPE" | "REGION_SCOPE" | "CAPABILITY_SCOPE"
  | "WRITE_DISABLED" | "INVALID_RECEIPT" | "ARGUMENT_HASH" | "TOOL_TIMEOUT" | "TOOL_CANCELLED" | "INVALID_OUTPUT"
  | "TOOL_POLICY_DENIED" | "TOOL_APPROVAL_REQUIRED" | "TOOL_POLICY_UNAVAILABLE"
  | "OUTPUT_WITHHELD" | "TOOL_PAYLOAD_BLOCKED" | "RESULT_ACCESS" | "UNKNOWN_OUTCOME" | "AUDIT_UNAVAILABLE";

export class ToolGatewayError extends GraphExecutionError {
  constructor(readonly reason: ToolRejection,
    readonly evidence: ToolAttemptOutcome = { effect: "not-executed", code: "rejected" }, options?: ErrorOptions) {
    super(reason === "OUTPUT_WITHHELD" || reason === "TOOL_PAYLOAD_BLOCKED" || reason === "TOOL_POLICY_DENIED" || reason === "TOOL_APPROVAL_REQUIRED" || reason === "TOOL_POLICY_UNAVAILABLE" ? reason :
      reason === "TOOL_TIMEOUT" ? "TOOL_TIMEOUT" : reason === "UNKNOWN_OUTCOME" || reason === "TOOL_CANCELLED" ? "TOOL_OUTCOME_UNKNOWN" :
      ["TOOL_PERMISSION", "CONNECTOR_PERMISSION", "SHARE_UNAVAILABLE", "ORGANISATION_POLICY", "RESULT_ACCESS",
        "RESOURCE_SCOPE", "REGION_SCOPE", "CONNECTOR_MODE", "CAPABILITY_SCOPE"].includes(reason)
        ? "TOOL_ACCESS_DENIED" : "INVALID_TOOL_RESPONSE", options);
  }
}
