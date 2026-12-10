import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseExecutionBody } from "../validation";

export function artifactHandlers(context: (request: TransportRequest, mutation?: boolean) =>
  Promise<{ artifacts: Awaited<ReturnType<TransportDependencies["investigationContext"]>>["artifacts"];
    actor: { principalId: string; organisationId: string; requestId: string }; current(): boolean }>) {
  const reply = (status: number, read: { data: unknown; current(): boolean }, sessionCurrent: () => boolean) =>
    ({ status, body: { data: read.data }, sessionCurrent, disclosureCurrent: read.current });
  return {
    listArtifacts: async request => {
      const { artifacts, actor, current } = await context(request), route = apiContract.listArtifacts;
      const p = route.pathParams.safeParse(request.params), q = route.query.safeParse(request.query ?? {});
      if (!p.success || !q.success) return invalid();
      return reply(200, await artifacts.list(actor, p.data.id, q.data.after, current), current);
    },
    captureArtifact: async request => {
      const { artifacts, actor, current } = await context(request, true), route = apiContract.captureArtifact;
      const p = route.pathParams.safeParse(request.params), b = route.body.safeParse(parseExecutionBody(request.body));
      if (!p.success || !b.success) return invalid();
      return reply(201, await artifacts.capture(actor, p.data.id, b.data, current), current);
    },
    inspectArtifact: async request => {
      const { artifacts, actor, current } = await context(request);
      const p = apiContract.inspectArtifact.pathParams.safeParse(request.params);
      if (!p.success) return invalid();
      return reply(200, await artifacts.inspect(actor, p.data.id, p.data.artifactId, current), current);
    },
    listArtifactVersions: async request => {
      const { artifacts, actor, current } = await context(request);
      const p = apiContract.listArtifactVersions.pathParams.safeParse(request.params);
      if (!p.success) return invalid();
      return reply(200, await artifacts.history(actor, p.data.id, p.data.artifactId, current), current);
    },
    readArtifactVersion: async request => {
      const { artifacts, actor, current } = await context(request);
      const p = apiContract.readArtifactVersion.pathParams.safeParse(request.params);
      if (!p.success) return invalid();
      return reply(200, await artifacts.exact(actor, p.data.id, p.data.artifactId, Number(p.data.version), current), current);
    },
    exportArtifactVersion: async request => {
      const { artifacts, actor, current } = await context(request, true), route = apiContract.exportArtifactVersion;
      const p = route.pathParams.safeParse(request.params), b = route.body.safeParse(parseExecutionBody(request.body));
      if (!p.success || !b.success) return invalid();
      return reply(200, await artifacts.exportVersion(actor, p.data.id, p.data.artifactId, Number(p.data.version), b.data.format, b.data.generation, current), current);
    },
    archiveArtifact: async request => {
      const { artifacts, actor, current } = await context(request, true), route = apiContract.archiveArtifact;
      const p = route.pathParams.safeParse(request.params), b = route.body.safeParse(parseExecutionBody(request.body));
      if (!p.success || !b.success) return invalid();
      return reply(200, await artifacts.archive(actor, p.data.id, p.data.artifactId, b.data.expectedRevision, b.data.generation, current), current);
    }
  } satisfies Record<"listArtifacts" | "captureArtifact" | "inspectArtifact" | "listArtifactVersions" | "readArtifactVersion" | "exportArtifactVersion" | "archiveArtifact", Handler>;
}

export function artifactOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  return artifactHandlers(async (request,mutation) => {
    const { artifacts, authentication } = await deps.investigationContext();
    if (mutation) return { artifacts, ...await executionMutationActor(request, authentication) };
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    return { artifacts, current, actor: { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId } };
  });
}
