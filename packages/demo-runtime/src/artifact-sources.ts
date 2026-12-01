import { PlatformNotFoundError, type ArtifactSources, type RequestActor, type ScoutService } from "@agentcontext/application";
import type { ExecutionService } from "@agentcontext/application/execution";
import { ArtifactSourceDto, InvestigationProvenanceDto, ScoutProvenanceDto, LambdaReportDto } from "@agentcontext/contracts";
import { InvestigationReportDto, PublishedSearchOutputDto } from "@agentcontext/contracts/investigation";
import { canonicalJson, sha256, type ArtifactSource, type CompositionSnapshot } from "@agentcontext/domain";
import type { InMemoryToolResults } from "@agentcontext/adapters-mock/execution";

const unavailable = () => new PlatformNotFoundError("Artifact source unavailable");
async function profile(principalId: string, composition: CompositionSnapshot) {
  return { principalId, agentProfileId: composition.agentProfileId, agentProfileVersionId: composition.agentProfileVersionId,
    graph: composition.graph, compositionDigest: await sha256(canonicalJson(JSON.parse(JSON.stringify(composition)))) };
}
export function artifactSources(executions: ExecutionService, scouts: ScoutService, results: InMemoryToolResults, native: boolean): ArtifactSources {
  async function investigation(actor: RequestActor, ws: string, source: Extract<ArtifactSource,{kind:"lambda-investigation"}>, session: () => boolean) {
    const read = await executions.artifactInvestigation(actor, ws, source.executionId, session);
    const e = read.record, content = InvestigationReportDto.parse(read.content);
    if (content.executionId !== e.id || e.id !== source.executionId || content.id !== e.id + ":report" ||
        content.observedAt !== e.createdAt || content.mode !== (native ? "simulated-graph" : "browser-replay") ||
        e.compositionSnapshot.graph.id !== "graph-investigator" || e.compositionSnapshot.graph.version !== 2) throw unavailable();
    const entries = results.consumed(e);
    for (const link of content.evidence) {
      const entry = entries.find(v => v.invocationId === link.invocationId && v.ref === link.resultRef);
      if (!entry || entry.result.attemptId !== link.attemptId || entry.result.tool.id !== link.tool.id ||
          entry.result.tool.version !== link.tool.version || (entry.result.connectorId && !read.authorities.some(a =>
            a.invocationId === link.invocationId && a.connectorId === entry.result.connectorId))) throw unavailable();
    }
    if (!native && (entries.length || content.evidence.length || content.citations.length || content.charts.length)) throw unavailable();
    const citations = content.citations.map(({ evidence, citation }) => {
      const link = content.evidence.find(v => v.id === evidence && v.tool.id === "search-published");
      const entry = entries.find(v => v.invocationId === link?.invocationId);
      if (!entry || !PublishedSearchOutputDto.parse(entry.result.value).citations.some(c => canonicalJson(c) === canonicalJson(citation))) throw unavailable();
      const { workspaceId, collectionId, documentId, revisionId, chunkId } = citation;
      return { workspaceId, collectionId, documentId, revisionId, chunkId };
    });
    const provenance = InvestigationProvenanceDto.parse({ ...await profile(e.principalId, e.compositionSnapshot), source,
      authorities: read.authorities.map(a => ({ ...a, consentIds: a.consentIds ?? [] })),
      evidence: content.evidence.map(({ id, invocationId, attemptId, resultRef }) => ({ id, invocationId, attemptId, resultRef })), citations });
    return { content, provenance, mode: content.mode, completeness: content.status, current: read.current };
  }
  return {
    async capture(actor, ws, raw, session) {
      const source = ArtifactSourceDto.parse(raw);
      if (source.kind === "lambda-investigation") return investigation(actor, ws, source, session);
      const read = await scouts.artifactReport(actor, ws, source, session);
      const content = LambdaReportDto.parse(read.report);
      const provenance = ScoutProvenanceDto.parse({ ...await profile(actor.principalId, read.pin.composition), source,
        reportId: content.id, triggerVersion: read.pin.version, bindings: read.pin.bindings, occurrenceIds: read.occurrenceIds,
        observations: read.observations, episodeIds: read.episodeIds, investigations: content.investigations });
      return { content, provenance, mode: "simulated-graph", completeness: content.complete ? "complete" : "partial", current: read.current };
    },
    async guard(actor, ws, version, session) {
      const source = version.source;
      if (source.kind === "lambda-investigation") {
        const fresh = await investigation(actor, ws, source, session);
        if (canonicalJson(fresh.provenance) !== canonicalJson(version.provenance) || await sha256(canonicalJson(fresh.content)) !== version.digest) throw unavailable();
        return fresh.current;
      }
      const p = ScoutProvenanceDto.parse(version.provenance);
      if (canonicalJson(source) !== canonicalJson(p.source) || p.principalId !== actor.principalId) throw unavailable();
      const read = await scouts.artifactReport(actor, ws, source, session, p);
      if (read.pin.version !== p.triggerVersion || (await profile(actor.principalId, read.pin.composition)).compositionDigest !== p.compositionDigest ||
          canonicalJson(read.pin.bindings.map(b => ({ ...b }))) !== canonicalJson(p.bindings) ||
          canonicalJson(read.observations) !== canonicalJson(p.observations)) throw unavailable();
      return read.current;
    }
  };
}
