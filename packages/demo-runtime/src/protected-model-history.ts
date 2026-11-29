import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { guardrailLimits, modelOutputBlock, safeContent } from "@agentcontext/domain";
import type { ExecutionCheckpoint } from "@agentcontext/domain/execution";

/** The native checkpoint can legitimately contain the exact pinned system prefix. Only exempt it at its typed location. */
export function safeCheckpointModelContent(record: ExecutionCheckpoint, trusted: readonly string[]) {
  const safe = (value: unknown) => safeContent(value, guardrailLimits.checkpointBytes, trusted);
  function channel(name: string, value: unknown): boolean {
    if (name === "__start__" && value && typeof value === "object" && "data" in value) {
      const { data, ...rest } = value;
      return safe(rest) && channel("data", data);
    }
    if (name !== "data") return safe(value);
    const parsed = RuntimeGraphStateDto.safeParse(value);
    if (!parsed.success) return safe(value);
    const { messages, outcome, ...rest } = parsed.data;
    if (outcome && modelOutputBlock(outcome, trusted)) return false;
    if (!trusted.every((text, i) => messages[i]?.role === "system" && messages[i].text === text)) return false;
    const remaining = messages.slice(trusted.length);
    return remaining.every(m => m.role !== "system" && (m.role !== "assistant" || !modelOutputBlock(m, trusted))) && safe(remaining) && safe(rest);
  }
  const envelope = NativeGraphEnvelopeDto.safeParse(record.state);
  if (!envelope.success) return safe(record.state) && safe(record.pendingWrites);
  const { channel_values, ...header } = envelope.data.checkpoint;
  return safe([header, envelope.data.metadata, envelope.data.newVersions]) &&
    Object.entries(channel_values).every(([name, value]) => safe(name) && channel(name, value)) &&
    record.pendingWrites.every(({value, ...write}) => safe(write) && channel(write.channel, value));
}
