import { useIsMutating, useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import type { ControlVersion, LabChange, LabSnapshot } from "@agentcontext/contracts";
import { protectedReadAgeMs, useCurrentRead } from "./current-connector-read";
import { sessionWriteKey } from "./realm-write";

export type ScenarioCommand = LabChange |
  (ControlVersion & { operation: "load"; id: string }) |
  (ControlVersion & { operation: "reset" });

type Receipt = { operation: string; generation: number; revision: number };

const mutationKey = [...sessionWriteKey, "scenario-lab"];
export const ownerControlsOnly = "Only organisation owners can inspect and change demo scenarios.";

export function controlPin(data: LabSnapshot): ControlVersion {
  return { expectedGeneration: data.generation, expectedRevision: data.revision };
}

function matches(data: LabSnapshot, pin: ControlVersion) {
  return data.generation === pin.expectedGeneration && data.revision === pin.expectedRevision;
}

function isForbidden(error: unknown) {
  return error instanceof AgentContextApiError && error.details.code === "FORBIDDEN";
}

export function useScenarioControl({ client, user, enabled, replaceRealm }: {
  client: AgentContextApiClient;
  user: Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
  enabled: boolean;
  replaceRealm(message?: string): void;
}) {
  const cache = useQueryClient();
  const key = ["scenario-lab", user.organisationId, user.id];
  const owner = user.organisationRole === "organisation-owner";
  const busy = useIsMutating({ mutationKey: sessionWriteKey }) > 0;
  const latest = useMutationState({ filters: { mutationKey, exact: true }, select: entry => entry.state }).at(-1);
  const pending = latest?.status === "pending";
  const pendingCommand = latest?.variables as ScenarioCommand | undefined;
  const replacing = pending && (pendingCommand?.operation === "load" || pendingCommand?.operation === "reset");

  async function read(signal: AbortSignal) {
    try {
      const snapshot = await client.listDemoScenarios(signal);
      if (snapshot.qa) {
        // A QA response may already have been disclosed when another browser replaces its generation.
        const health = await client.health(signal);
        signal.throwIfAborted();
        if (health.mode !== snapshot.mode || health.qa?.generation !== snapshot.generation ||
            health.qa.profileId !== snapshot.qa.profileId || health.qa.fixtureVersion !== snapshot.qa.fixtureVersion) {
          replaceRealm();
          throw new Error("The QA generation changed. Refresh simulation controls.");
        }
      }
      return snapshot;
    } catch (error) {
      if (isForbidden(error)) void cache.invalidateQueries({ queryKey: ["user"], exact: true });
      throw error;
    }
  }

  const authPending = useIsMutating({ mutationKey: sessionWriteKey, exact: true }) > 0;
  const query = useCurrentRead(key, owner && enabled && !authPending, read, { shared: true });
  const data = replacing ? undefined : query.data;
  const mutation = useMutation<Receipt | undefined, Error, ScenarioCommand>({
    mutationKey,
    mutationFn: async (command: ScenarioCommand) => {
      await cache.cancelQueries({ queryKey: key, exact: true });
      const fresh = await read(AbortSignal.timeout(protectedReadAgeMs));
      if (!matches(fresh, command)) {
        throw new Error("Scenario controls changed. Review the current state and retry.");
      }
      const pin = controlPin(fresh);
      const replacement = command.operation === "load" || command.operation === "reset";
      try {
        if (command.operation === "load") await client.loadDemoScenario(command.id, pin);
        else if (command.operation === "reset") await client.reset(pin);
        else {
          const receipt = await client.changeScenarioLab(command);
          const operation = command.operation === "activate" ? "activate " + command.rule.id :
            command.operation === "clear" ? "clear " + command.id :
            command.operation === "advance" ? "advance " + command.milliseconds + " ms" : command.operation;
          return { operation, generation: receipt.generation, revision: receipt.revision };
        }
      } catch (error) {
        if (isForbidden(error)) void cache.invalidateQueries({ queryKey: ["user"], exact: true });
        if (error instanceof AgentContextApiError && error.details.code !== "INTERNAL") {
          throw error;
        }
        if (replacement && fresh.qa) {
          const health = await client.health(AbortSignal.timeout(protectedReadAgeMs)).catch(() => undefined);
          const generationChanged = health?.mode === fresh.mode && health.qa?.profileId === fresh.qa.profileId &&
            health.qa.fixtureVersion === fresh.qa.fixtureVersion && health.qa.generation !== pin.expectedGeneration;
          const message = generationChanged
            ? "The QA generation changed before the replacement response could be verified. Review the current session."
            : "The replacement outcome could not be confirmed. Review the current scenario before retrying.";
          // The response never changes cookies. Retire the old realm and observe the actual cookie session afresh.
          replaceRealm(message);
          throw new Error(message, { cause: error });
        }
        throw new Error("The control outcome could not be confirmed. Check the current state before retrying.", { cause: error });
      }
      replaceRealm();
      return undefined;
    },
    onSettled: async () => {
      await cache.cancelQueries({ queryKey: key, exact: true });
      await cache.invalidateQueries({ queryKey: key, exact: true });
    }
  });

  function send(command: ScenarioCommand) {
    // TanStack marks the mutation pending synchronously. Check the cache, including session writes,
    // so two events in the same render cannot both enter.
    if (owner && enabled && !cache.isMutating({ mutationKey: sessionWriteKey })) mutation.mutate(command);
  }

  const error = latest?.error ?? query.error;
  const receipt = latest?.data as Receipt | undefined;

  return {
    data, send, busy, pending, replacing, error,
    readLatest: () => replacing ? undefined : query.readLatest(),
    denied: !owner || isForbidden(query.error),
    loading: owner && enabled && !data && !query.error,
    acknowledged: !pending && receipt && data && receipt.revision === data.revision &&
      receipt.generation === data.generation ? receipt : undefined,
    refresh: () => void query.refetch()
  };
}

export type ScenarioControl = ReturnType<typeof useScenarioControl>;
