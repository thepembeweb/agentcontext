import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { ModelMessageDto, ModelResultDto } from "./model-gateway";
import { VersionedReferenceDto } from "./agent-composition";
import { CheckpointJsonDto, ToolInvocationResultLinkDto } from "./execution-recovery";

const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const channelVersions = z.record(z.string(), z.union([uint, z.string().max(128)]));
export const RuntimeGraphStateDto = z.object({
  format: z.literal(1), graph: VersionedReferenceDto, executionId: z.string().min(1).max(128),
  steps: uint, turn: uint, messages: z.array(ModelMessageDto).max(200),
  outcome: ModelResultDto.shape.outcome.nullable(),
  edge: z.object({ parentId: z.string().min(1), links: z.array(ToolInvocationResultLinkDto).max(100) }).strict().nullable(),
  finished: z.boolean()
}).strict();
export type RuntimeGraphState = z.infer<typeof RuntimeGraphStateDto>;
export const NativeGraphEnvelopeDto = z.object({
  format: z.literal(1),
  checkpoint: z.object({
    v: z.literal(4), id: z.string().min(1).max(128), ts: TimestampDto,
    channel_values: z.record(z.string(), CheckpointJsonDto), channel_versions: channelVersions,
    versions_seen: z.record(z.string(), channelVersions)
  }).strict(),
  metadata: z.object({ source: z.enum(["input", "loop", "update", "fork"]), step: z.number().int(),
    parents: z.record(z.string(), z.string()) }).strict(),
  newVersions: channelVersions
}).strict();
