import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { RefineryAssessmentInput } from "@agentcontext/contracts";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Record = Awaited<ReturnType<AgentContextApiClient["getRefinementSession"]>>;

export function RefineryPanel({ client, workspace }: { client: AgentContextApiClient; workspace: Workspace | undefined }) {
  const queryClient = useQueryClient();
  const workspaceId = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const [selected, setSelected] = useState("");
  const [jobId, setJobId] = useState("");
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("architecture documentation");
  const sessions = useQuery({ queryKey: ["refinery", workspaceId, "sessions"], enabled,
    queryFn: () => client.listRefinementSessions(workspaceId), refetchInterval: 1000, refetchIntervalInBackground: true });
  const jobs = useQuery({ queryKey: ["refinery", workspaceId, "jobs"], enabled,
    queryFn: () => client.listIngestionJobs(workspaceId), refetchInterval: 1000, refetchIntervalInBackground: true });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["refinery", workspaceId] });
  const create = useMutation({ mutationFn: () => client.createRefinementSession(workspaceId, { ingestionJobId: jobId, title, objective }),
    onSuccess: async (created) => { setSelected(created.session.id); await refresh(); } });
  useEffect(() => () => {
    void queryClient.cancelQueries({ queryKey: ["refinery", workspaceId] });
    queryClient.removeQueries({ queryKey: ["refinery", workspaceId] });
  }, [workspaceId, queryClient]);
  if (!workspace || workspace.type !== "knowledge") return <section><h2>Knowledge Refinery</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Knowledge Refinery</h2><p>Resource access is required.</p></section>;
  if (sessions.error || jobs.error) return <section><h2>Knowledge Refinery</h2><ErrorMessage error={sessions.error || jobs.error} /></section>;
  const active = sessions.data?.find((item) => item.session.id === selected);
  const canWrite = workspace.access.permissions.includes("knowledge:update");
  return <section><h2>Knowledge Refinery</h2>
    <p>Scripted interviews use unverified source and interview evidence. Drafts are not published.</p>
    {workspace.access.permissions.includes("knowledge:create") && <form className="card stack" onSubmit={(event) => {
      event.preventDefault(); create.mutate();
    }}>
      <h3>Start refinement</h3>
      <label>Ingestion job<select value={jobId} required onChange={(event) => setJobId(event.target.value)}>
        <option value="">Select a completed ingestion job</option>
        {jobs.data?.filter((job) => job.status === "completed").map((job) => <option value={job.id} key={job.id}>{job.id}</option>)}
      </select></label>
      <label>Session title<input required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Objective<input required maxLength={1000} value={objective} onChange={(event) => setObjective(event.target.value)}
        list="refinery-objectives" /></label>
      <datalist id="refinery-objectives">{["architecture documentation", "architecture decision record", "operational runbook",
        "business process", "system behaviour", "troubleshooting guide", "incident knowledge", "technical onboarding"]
        .map((item) => <option key={item} value={item} />)}</datalist>
      <button disabled={create.isPending}>Create refinement session</button><ErrorMessage error={create.error} />
    </form>}
    <h3>Sessions</h3>
    {sessions.data?.length === 0 && <p>No accessible refinement sessions.</p>}
    <ul>{sessions.data?.map((record) => <li key={record.session.id}><button className="quiet"
      onClick={() => setSelected(record.session.id)}>{record.session.title} ({record.session.status})</button></li>)}</ul>
    {active && <RefineryEditor key={active.session.id} client={client} workspaceId={workspaceId}
      record={active} canWrite={canWrite} canVerify={workspace.access.permissions.includes("knowledge:publish")} refresh={refresh} />}
  </section>;
}

function RefineryEditor({ client, workspaceId, record, canWrite, canVerify, refresh }: {
  client: AgentContextApiClient; workspaceId: string; record: Record; canWrite: boolean; canVerify: boolean; refresh: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [answer, setAnswer] = useState("");
  const [markdown, setMarkdown] = useState(record.draftMarkdown ?? "");
  const [loadedVersion, setLoadedVersion] = useState(record.version);
  const [collectionId, setCollectionId] = useState("");
  const [convertedSlug, setConvertedSlug] = useState("");
  const collections = useQuery({ queryKey: ["knowledge", workspaceId, "collections"],
    queryFn: () => client.listCollections(workspaceId), enabled: !!workspaceId });
  const question = record.session.questions.at(-1);
  const editable = record.session.status === "active" || record.session.status === "awaiting-answer";
  const mutation = useMutation({
    mutationFn: async (action: "answer" | "generate" | "edit" | "review" | "cancel") => {
      if (action === "answer") {
        if (!question) throw new Error("No active question");
        return client.answerRefinementQuestion(workspaceId, record.session.id,
          { questionId: question.id, text: answer, expectedVersion: record.version });
      }
      if (action === "generate") return client.generateRefinementDraft(workspaceId, record.session.id, record.version);
      if (action === "edit") return client.editRefinementDraft(workspaceId, record.session.id, markdown, loadedVersion);
      if (action === "cancel") return client.cancelRefinementSession(workspaceId, record.session.id, record.version);
      return client.reviewRefinementDraft(workspaceId, record.session.id, record.version);
    },
    onSuccess: async (result, action) => {
      if (action === "answer") {
        setAnswer("");
        setLoadedVersion((version) => version === record.version ? result.version : version);
      }
      if (action === "generate" || action === "edit") { setMarkdown(result.draftMarkdown ?? ""); setLoadedVersion(result.version); }
      await refresh();
    }
  });
  const assessment = useMutation({
    mutationFn: (input: Parameters<AgentContextApiClient["assessRefinementEvidence"]>[2]) =>
      client.assessRefinementEvidence(workspaceId, record.session.id, input),
    onSuccess: async (result) => {
      setLoadedVersion((version) => version === record.version ? result.version : version);
      await refresh();
    }
  });
  const convert = useMutation({
    mutationFn: () => client.convertRefinementSession(workspaceId, record.session.id, {
      collectionId, title: record.session.title, slug: convertedSlug,
      description: "", tags: [], changeSummary: "Converted from completed Refinery review",
      expectedVersion: record.version
    }),
    onSuccess: async () => {
      await refresh();
      await queryClient.invalidateQueries({ queryKey: ["knowledge", workspaceId] });
    }
  });
  const assessmentControl = (target: "claim" | "gap" | "contradiction", targetId: string, initialStatus: string) => canWrite &&
    editable && <AssessmentForm key={targetId} target={target} targetId={targetId}
      version={record.version} evidence={record.evidence} canVerify={canVerify} initialStatus={initialStatus}
      pending={assessment.isPending || mutation.isPending}
      save={(input) => assessment.mutate(input)} />;
  return <article className="card stack"><h3>{record.session.title}</h3>
    <p>Objective: {record.session.objective} · {record.session.status} · version {record.version}</p>
    <details><summary>Source material</summary>{record.source.sources.map((source) => <div key={source.snapshotId}>
      <h4>{source.title}</h4><p>{source.sourceLocator} · revision {source.sourceRevision ?? "unknown"}</p><pre>{source.content}</pre>
    </div>)}</details>
    <h4>Candidate claims and evidence</h4>
    {record.claims.map((claim) => <div key={claim.id}><p>{claim.statement} ({claim.classification}, {claim.verificationStatus};
      evidence: {claim.evidenceIds.join(", ")})</p>{assessmentControl("claim", claim.id, claim.verificationStatus)}</div>)}
    <details><summary>Evidence details</summary>{record.evidence.map((item) => <p key={item.id}>
      {item.id}: {item.type === "source" ? `${item.sourceLocator} — ${item.sourceExcerpt}` :
        item.type === "interview" ? `interview answer ${item.interviewAnswerId}` : "inferred"} ({item.verificationStatus})
    </p>)}</details>
    <h4>Unresolved gaps and potential conflicts</h4>
    {record.gaps.map((gap, index) => {
      const gapId = record.gapIds[index];
      if (!gapId) throw new Error("Missing refinement gap identifier");
      const status = record.session.unresolvedGapIds.includes(gapId) ? "open" : "resolved";
      return <div key={gapId}><p>{gap} ({status})</p>
        {record.questionEvidence.filter((item) => item.target === "gap" && item.targetId === gapId)
          .map((item) => <p key={item.evidenceId}>Interview evidence to review: {item.evidenceId}</p>)}
        {assessmentControl("gap", gapId, status)}</div>;
    })}
    {record.contradictions.map((item, index) => {
      const contradictionId = record.contradictionIds[index];
      if (!contradictionId) throw new Error("Missing refinement contradiction identifier");
      const latest = [...record.assessments].reverse().find((review) => review.target === "contradiction" && review.targetId === contradictionId);
      const status = latest?.status ?? "open";
      return <div key={contradictionId}><p>{item.description} ({item.snapshotIds.join(", ")}; {status})</p>
        {record.questionEvidence.filter((entry) => entry.target === "contradiction" && entry.targetId === contradictionId)
          .map((entry) => <p key={entry.evidenceId}>Interview evidence to review: {entry.evidenceId}</p>)}
        {assessmentControl("contradiction", contradictionId, status)}</div>;
    })}
    <details><summary>Assessment history</summary>{record.assessments.map((entry) => <p key={entry.id}>
      {entry.target} {entry.targetId}: {entry.status} — {entry.rationale} (evidence: {entry.evidenceIds.join(", ") || "none"};
      reviewed by {entry.reviewedBy} at {entry.reviewedAt})
    </p>)}</details>
    <h4>Interview history</h4>
    {record.session.questions.map((item) => <div key={item.id}><p>{item.text}</p><p>Why: {item.rationale}</p>
      {record.session.answers.filter((entry) => entry.questionId === item.id).map((entry) => <p key={entry.id}>Answer: {entry.text}</p>)}
    </div>)}
    {record.session.status === "awaiting-answer" && canWrite && <form className="stack" onSubmit={(event) => {
      event.preventDefault(); mutation.mutate("answer");
    }}>
      <p>{record.promptMode === "manual" ? "Manual clarification: the scripted adapter does not interpret this answer." : "Scripted question"}</p>
      <label>Answer<textarea required maxLength={10000} value={answer} onChange={(event) => setAnswer(event.target.value)} /></label>
      <button disabled={mutation.isPending}>Save answer</button>
    </form>}
    {canWrite && editable && record.draftMarkdown === null && <button disabled={mutation.isPending}
      onClick={() => mutation.mutate("generate")}>Generate draft</button>}
    {record.draftMarkdown !== null && <div className="stack"><h4>Unpublished draft</h4>
      {record.session.currentStage !== "draft" && editable &&
        <p>Refinement information changed after this draft was generated. Review and save the draft before submitting it.</p>}
      <label>Draft Markdown<textarea rows={12} value={markdown} readOnly={!canWrite || !editable}
        onChange={(event) => setMarkdown(event.target.value)} /></label>
      <h5>Draft preview</h5><pre>{markdown}</pre>
      {canWrite && editable && <>
        <button disabled={mutation.isPending} onClick={() => mutation.mutate("edit")}>Save draft</button>
        <button disabled={mutation.isPending || markdown !== record.draftMarkdown || record.session.currentStage !== "draft"}
          onClick={() => mutation.mutate("review")}>Submit for review</button>
      </>}
    </div>}
    {record.session.status === "in-review" && record.draftMarkdown !== null && canWrite && <div className="stack">
      <h4>Convert to knowledge document</h4>
      <label>Target collection<select value={collectionId} required onChange={(event) => setCollectionId(event.target.value)}>
        <option value="">Select collection</option>
        {collections.data?.filter((collection) => collection.status === "active").map((collection) =>
          <option key={collection.id} value={collection.id}>{collection.name}</option>)}
      </select></label>
      <label>Document slug<input pattern="[a-z0-9]+(-[a-z0-9]+)*" required maxLength={200}
        value={convertedSlug} onChange={(event) => setConvertedSlug(event.target.value)} /></label>
      <button disabled={convert.isPending || !collectionId || !convertedSlug} onClick={() => convert.mutate()}>
        Create document from reviewed draft
      </button>
      <ErrorMessage error={convert.error} />
    </div>}
    {canWrite && editable && <button disabled={mutation.isPending || (record.draftMarkdown !== null && markdown !== record.draftMarkdown)}
      onClick={() => mutation.mutate("cancel")}>Cancel refinement session</button>}
    <ErrorMessage error={mutation.error} />
    <ErrorMessage error={assessment.error} />
  </article>;
}

function AssessmentForm({ target, targetId, version, evidence, canVerify, initialStatus, pending, save }: {
  target: "claim" | "gap" | "contradiction"; targetId: string; version: number; evidence: Record["evidence"];
  canVerify: boolean; initialStatus: string; pending: boolean;
  save: (input: Parameters<AgentContextApiClient["assessRefinementEvidence"]>[2]) => void;
}) {
  const [status, setStatus] = useState(initialStatus);
  const [rationale, setRationale] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const statuses = target === "claim" ? ["unverified", "supported", "disputed", ...(canVerify || initialStatus === "verified" ? ["verified"] : []), "rejected"]
    : ["open", "resolved"];
  return <details><summary>Review {target} {targetId}</summary>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const input = RefineryAssessmentInput.safeParse({ target, targetId, status, rationale, evidenceIds: selected, expectedVersion: version });
      if (!input.success) { setError("Enter a rationale and select valid evidence."); return; }
      if (["verified", "supported", "resolved"].includes(status) && selected.length === 0) {
        setError("Select evidence for this decision."); return;
      }
      setError("");
      save(input.data);
    }}>
      <label>Assessment status<select value={status} onChange={(event) => setStatus(event.target.value)}>
        {statuses.map((value) => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <label>Assessment rationale<textarea required maxLength={1000} value={rationale}
        onChange={(event) => setRationale(event.target.value)} /></label>
      <fieldset><legend>Supporting evidence</legend>{evidence.map((item) => <label key={item.id}>
        <input type="checkbox" checked={selected.includes(item.id)} onChange={(event) =>
          setSelected((previous) => event.target.checked ? [...previous, item.id] : previous.filter((id) => id !== item.id))} />
        {item.id} ({item.type})
      </label>)}</fieldset>
      <button disabled={pending}>Save assessment</button>
      {error && <p role="alert">{error}</p>}
    </form>
  </details>;
}
