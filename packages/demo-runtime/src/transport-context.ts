import { PlatformConflictError, type AuthenticationService, type RefineryExecution, type RefineryService, type RequestActor } from "@agentcontext/application";
import type { createDemoRuntime } from "./index";

/** Bind every service used by a request to the same generation, including work outside the operation tails. */
export function demoTransportContext(runtime: Awaited<ReturnType<typeof createDemoRuntime>>) {
  const state = runtime.state;
  return {
    service: async () => state.agentService,
    clock:state.clock, generationCurrent:() => state === runtime.state,
    mode:state.controls.mode,
    get qaEnvironment() {
      return runtime.qaEnvironment && { ...runtime.qaEnvironment, generation: runtime.state.simulationGeneration };
    },
    qaFixtureContext: () => {
      if (!state.qaStatus) return undefined;
      const { fixtureVersion, profileId, scenarioId, mode, defaultOwnerId, preparation, personas } = state.qaStatus;
      return {
        fixtureVersion, profileId, scenarioId, mode, defaultOwnerId, preparation,
        generation: state.simulationGeneration, revision: state.controls.controlRevision,
        personas: personas.map(({ id, userId, displayName, email, purpose, organisationRole, accountState, switchEligibility, memberships, aliases }) =>
          ({ id, userId, displayName, email, purpose, organisationRole, accountState, switchEligibility, memberships, aliases }))
      };
    },
    lab: async () => runtime,
    authentication: async () => state.authentication,
    workspaces: async () => state.workspaces,
    users: async () => state.users,
    governance: async () => state.governance,
    grants: async () => state.resourceGrants,
    knowledge: async () => state.knowledge,
    publication: async () => state.publication,
    sources: async () => state.sources,
    investigationContext: async () => state.investigationContext(),
    managementContext: async () => {
      const { management, authentication } = state;
      return { service: management, authentication };
    },
    awsSetupContext: async (request: { sessionToken: string | null; csrfToken: string | null; requestId: string },write: boolean) => {
      const token = request.sessionToken ?? "";
      const session = write ? await state.authentication.mutationSession(token,request.csrfToken ?? "") : await state.authentication.observationSession(token);
      return { actor: { organisationId: session.user.organisationId,principalId: session.user.id,requestId: request.requestId },
        service: state.awsSetup,current: session.current };
    },
    githubManagementContext: async (request: { sessionToken: string | null; csrfToken: string | null; requestId: string }, write: boolean) => {
      const token = request.sessionToken ?? "";
      const session = write ? await state.authentication.mutationSession(token, request.csrfToken ?? "") :
        await state.authentication.observationSession(token);
      return { service: state.githubManagement({ organisationId: session.user.organisationId, principalId: session.user.id,
        requestId: request.requestId }, session.sessionId), current: session.current };
    },
    awsContext: async () => {
      const { awsConnectors, connectorGovernance, resourceGroups, migrations, authentication } = state;
      return { service: awsConnectors, governance: connectorGovernance, resourceGroups, migrations, authentication };
    },
    ingestion: async () => state.ingestion,
    refinery: async () => state.refinery,
    retrieval: async () => state.retrieval,
    evaluation: async () => state.evaluation,
    freshness: async () => state.freshness,
    runIngestion: async (workspaceId: string, id: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>) => {
      return runtime.runIngestion(workspaceId, id, (active) => {
        if (active !== state) throw new PlatformConflictError("Simulation changed");
        return authenticate(active.authentication);
      });
    },
    runRefinery: async (workspaceId: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>,
      prepare: (service: RefineryService, actor: RequestActor) => Promise<RefineryExecution>) => {
      return runtime.runRefinery(workspaceId, (active) => {
        if (active !== state) throw new PlatformConflictError("Simulation changed");
        return authenticate(active.authentication);
      }, prepare);
    }
  };
}
