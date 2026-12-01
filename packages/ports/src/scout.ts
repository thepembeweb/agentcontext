import type { AuditEvent, ScoutDefinition, ScoutEpisode, ScoutNotificationIntent, ScoutReading, ScoutVersion } from "@agentcontext/domain";

export interface ScoutState {
  /** Private reviewed destinations and durable reservations within this simulation generation. */
  reportSchedule?: { version: number; cadence: "daily" | "weekly"; due: string; lastPeriodId: string | null }[];
  destinations?: Record<number, import("@agentcontext/domain").TriggerVersion>;
  handoffs?: { id: string; episodeId: string; version: number; sourceExecutionId: string;
    state: "reserved" | "blocked" | "admitted" }[];
  definition: ScoutDefinition;
  versions: ScoutVersion[];
  readings: (ScoutReading & { disposition: "current" | "historical" })[];
  episodes: ScoutEpisode[];
  intents: ScoutNotificationIntent[];
}
export interface ScoutRepository {
  get(scoutId: string): ScoutState | null;
  commit(next: ScoutState, expectedRevision: number, audit: AuditEvent[], current: () => boolean):
    Promise<"committed" | "stale" | "unavailable" | "full">;
}
