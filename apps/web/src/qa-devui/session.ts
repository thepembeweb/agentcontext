import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { qaFixtureContextRoute as route, type QaFixtureContext } from "@agentcontext/contracts";
import type { SessionTransition } from "../App";

type Mode = QaFixtureContext["mode"];
type Persona = QaFixtureContext["personas"][number];

export const qaObservationAgeMs = 12_000;

// Deadlines bound observations. The transition must await cookie-writing requests before recovery.
function observationDeadline(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(qaObservationAgeMs)]);
}

async function qaHealth(client: AgentContextApiClient, mode: Mode, signal: AbortSignal) {
  const health = await client.health(signal);
  return health.mode === mode ? health.qa : undefined;
}

export function sameGeneration(
  health: Awaited<ReturnType<typeof qaHealth>>,
  expected: QaFixtureContext
) {
  return health?.profileId === expected.profileId && health.fixtureVersion === expected.fixtureVersion &&
    health.generation === expected.generation;
}

export async function loadQaContext(client: AgentContextApiClient, mode: Mode, signal: AbortSignal) {
  const read = observationDeadline(signal);
  const health = await qaHealth(client, mode, read);
  if (!health) return null;
  const response = await fetch(route.path, { method: route.method, credentials: "same-origin", cache: "no-store", signal: read });
  // Reconciliation outlives this fixture observation, and the owning client still aborts it on realm disposal.
  const recheckSession = () => void client.currentUser(AbortSignal.timeout(qaObservationAgeMs)).catch(() => undefined);
  if (response.status === 401) recheckSession();
  if (!response.ok) throw new Error("QA fixture context unavailable");
  const { data } = route.responses[200].parse(await response.json());
  if (data.mode !== mode || !sameGeneration(health, data) || !sameGeneration(await qaHealth(client, mode, read), data)) {
    recheckSession();
    throw new Error("QA fixture generation changed");
  }
  read.throwIfAborted();
  return data;
}

async function withClient<T>(signal: AbortSignal, run: (client: AgentContextApiClient) => Promise<T>) {
  signal.throwIfAborted();
  const client = new AgentContextApiClient();
  const dispose = () => client.dispose();
  signal.addEventListener("abort", dispose, { once: true });
  try { return await run(client); }
  finally {
    signal.removeEventListener("abort", dispose);
    dispose();
  }
}

async function observe(client: AgentContextApiClient, signal: AbortSignal) {
  try { return await client.currentUser(observationDeadline(signal)); }
  catch (error) {
    if (error instanceof AgentContextApiError && error.details.code === "UNAUTHORIZED") return null;
    throw error;
  }
}

const staleContext = "The QA fixture context changed. Review the current session and choose an available persona.";

function recovery(email?: string): Awaited<ReturnType<SessionTransition>> {
  return {
    message: "The current session could not be verified. Retry sign out to return to normal sign-in.",
    recover: signal => clearSession(signal, "Signed out. Continue with normal sign-in.", email)
  };
}

async function clearSession(signal: AbortSignal, message: string, email?: string) {
  try {
    await withClient(signal, async client => {
      if (await observe(client, signal)) await client.logout();
    });
  } catch { /* Verify the cookie session separately, including after an ambiguous response. */ }
  try {
    if (!await withClient(signal, client => observe(client, signal))) return { message, ...(email && { email }) };
  } catch { /* Preserve the recovery screen until sign-out is verified. */ }
  return recovery(email);
}

export function switchQaSession(sourceId: string, expected: QaFixtureContext, persona: Persona, onVerified?: () => void): SessionTransition {
  return async signal => {
    const fixturePassword = import.meta.env.VITE_QA_FIXTURE_PASSWORD;
    if (!fixturePassword || persona.switchEligibility !== "normal-login" || persona.userId === sourceId) return {};
    try {
      const source = await withClient(signal, async client => {
        const user = await observe(client, signal);
        if (!user || user.id !== sourceId) return user ? "changed" : "expired";
        const fresh = await loadQaContext(client, expected.mode, signal).catch(() => null);
        if (!fresh || fresh.actorId !== sourceId || !sameGeneration(fresh, expected) ||
            !fresh.personas.some(row => row.id === persona.id && row.userId === persona.userId &&
              row.email === persona.email && row.switchEligibility === "normal-login")) return "stale";
        try { await client.logout(); return "signed-out"; }
        catch { return "logout-failed"; }
      });
      if (source === "expired") return { message: "Your session ended. Sign in normally to continue." };
      if (source === "changed") return recovery();
      if (source === "stale") return { message: staleContext };
      const remaining = await withClient(signal, client => observe(client, signal));
      if (remaining && remaining.id !== sourceId) return recovery();
      if (source === "logout-failed" || remaining) {
        return { message: remaining
          ? "Sign-out could not be confirmed. Retry the switch or use Sign out."
          : "The sign-out response could not be confirmed. Continue with normal sign-in." };
      }

      const attempted = await withClient(signal, async client => {
        if (!sameGeneration(await qaHealth(client, expected.mode, observationDeadline(signal)), expected)) return false;
        try { await client.login(persona.email, fixturePassword); }
        catch { /* The actual current session decides whether the login took effect. */ }
        return true;
      });
      if (!attempted) return { message: "The QA generation changed. Sign in normally to continue." };

      return await withClient(signal, async client => {
        const current = await observe(client, signal);
        if (!current) return { email: persona.email, message: "Fixture sign-in failed. Use the account’s current credentials to sign in." };
        if (current.id === persona.userId && sameGeneration(await qaHealth(client, expected.mode, observationDeadline(signal)), expected)) {
          signal.throwIfAborted();
          onVerified?.();
          return {};
        }
        return clearSession(signal, "The intended QA session could not be confirmed. Continue with normal sign-in.", persona.email);
      });
    } catch {
      return recovery();
    }
  };
}
