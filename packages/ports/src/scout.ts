import type { AuditEvent, ScoutDefinition, ScoutEpisode, ScoutNotificationIntent, ScoutReading, ScoutVersion } from "@agentcontext/domain";

export interface ScoutState {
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
