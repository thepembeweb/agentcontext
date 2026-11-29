import { JiraCreateInputDto } from "@agentcontext/contracts/jira-write";
import type { ApprovalPreview, ModelJsonObject, VersionedReference } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import { LambdaConfigInputDto, LambdaListInputDto, LambdaLogsInputDto, LambdaMetricsV2InputDto } from "@agentcontext/contracts/lambda-tools";
import { LambdaMetricsInputDto } from "@agentcontext/contracts/model-gateway-fixtures";
import { KnowledgeSearchDto, CitationPointerDto } from "@agentcontext/contracts/knowledge-assistant";

/** The protected gateway has already verified the canonical hash and registry resource selection. */
export function approvalPreview(tool: VersionedReference, args: ModelJsonObject): ApprovalPreview {
  switch (tool.id + "@" + tool.version) {
    case "jira-create-issue@1": return { operation: "jira-create-issue@1", parameters: JiraCreateInputDto.parse(args), issueType: "Task", provider: "synthetic-jira" };
    case "lambda-list@2": {
      const { region } = LambdaListInputDto.parse(args);
      return { operation: "lambda-list@2", parameters: region ? { region } : {} };
    }
    case "lambda-config@2": {
      const { resourceId, region } = LambdaConfigInputDto.parse(args);
      return { operation: "lambda-config@2", parameters: { resourceId, region } };
    }
    case "lambda-metrics@1": {
      const { functionName, minutes } = LambdaMetricsInputDto.parse(args);
      return { operation: "lambda-metrics@1", parameters: { functionName, minutes } };
    }
    case "lambda-metrics@2": {
      const { resourceId, region, metric, statistic, window, periodSeconds } = LambdaMetricsV2InputDto.parse(args);
      return { operation: "lambda-metrics@2", parameters: { resourceId, region, metric, statistic, window, periodSeconds } };
    }
    case "lambda-logs@1": {
      const { resourceId, region, window, limit, category } = LambdaLogsInputDto.parse(args);
      return { operation: "lambda-logs@1", parameters: { resourceId, region, window, limit, ...(category && { category }) } };
    }
    case "search-published@2": return { operation: "search-published@2", queryDisclosure: "withheld" };
    case "search-published@3": {
      const { strategy, topK, rerank } = KnowledgeSearchDto.parse(args);
      return { operation: "search-published@3", queryDisclosure: "withheld", parameters: { strategy, topK, rerank } };
    }
    case "exact-citation@2": return { operation: "exact-citation@2", citation: CitationPointerDto.parse(args) };
    default: throw new ToolGatewayError("UNSUPPORTED_VERSION");
  }
}
