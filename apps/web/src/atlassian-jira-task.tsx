import { useRef, useState } from "react";
import type { AtlassianManagementCommand, AtlassianManagementOutcome } from "@agentcontext/contracts";
import type { AtlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import { Dialog, ErrorMessage } from "./ui";

type Task = Extract<AtlassianManagementOutcome, { kind: "jira-task" }>["result"];
type Operate = (command: AtlassianManagementCommand) => Promise<AtlassianManagementOutcome | undefined>;
const outcomes = {
  confirmed: "Confirmed",
  rejected: "Rejected by Jira",
  "in-flight": "In flight",
  "not-issued": "Not issued",
  "fresh-approval-required": "Fresh approval required",
  "operator-review-required": "Operator review required"
} as const;

export default function AtlassianJiraTask({ available, enrollments, pending, operate }: {
  available: boolean; enrollments: AtlassianSetupStatus[]; pending: boolean; operate: Operate;
}) {
  const [enrollmentId, select] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [reference, setReference] = useState("");
  const [decision, setDecision] = useState<"approved" | "denied">();
  const [result, setResult] = useState<Task>();
  const attempt = useRef<{ enrollment: string; summary: string; description: string; operationId: string } | undefined>(undefined);
  const enrollment = enrollments.find(item => item.id === enrollmentId) ?? enrollments[0];
  const [invalid, setInvalid] = useState(false);

  async function update(command: AtlassianManagementCommand) {
    const response = await operate(command);
    return response?.kind === "jira-task" ? response.result : undefined;
  }
  async function inspect(id: string) {
    setResult(undefined);
    const inspected = await update({ operation: "inspect-jira-task", executionId: id });
    if (inspected) setResult(inspected);
  }

  if (!available) return null;
  return <section className="card stack" aria-label="Governed Jira Task">
    <h3>Governed Jira Task</h3>
    {enrollment && <form className="stack" onSubmit={async event => {
      event.preventDefault();
      setResult(undefined);
      const values = { enrollment: enrollment.id, summary: summary.trim(), description: description.trim() };
      if (!values.summary || !values.description) { setInvalid(true); return; }
      setInvalid(false);
      if (attempt.current?.enrollment !== values.enrollment || attempt.current?.summary !== values.summary ||
          attempt.current?.description !== values.description) attempt.current = { ...values, operationId: crypto.randomUUID() };
      const task = await update({ operation: "prepare-jira-task", id: enrollment.id, setupRevision: enrollment.setupRevision,
        accessRevision: enrollment.accessRevision, operationId: attempt.current.operationId,
        request: { summary: values.summary, description: values.description } });
      if (task) { setReference(task.executionId); setResult(task); attempt.current = undefined; }
    }}>
      <label>Verified Jira enrollment<select value={enrollment.id} onChange={event => select(event.target.value)}>
        {enrollments.map(setup => <option key={setup.id} value={setup.id}>{setup.cloudId} · {setup.id}</option>)}
      </select></label>
      <label>Task summary<input required maxLength={120} value={summary} onChange={event => setSummary(event.target.value)} /></label>
      <label>Task description<textarea required maxLength={600} value={description} onChange={event => setDescription(event.target.value)} /></label>
      {invalid && <ErrorMessage error={new Error("Enter a visible Task summary and description.")} />}
      <button disabled={pending}>Prepare Jira Task</button>
    </form>}
    <form className="actions" onSubmit={event => { event.preventDefault(); void inspect(reference.trim()); }}>
      <label>Task operation reference<input required maxLength={128} value={reference} onChange={event => { setReference(event.target.value); setResult(undefined); }} /></label>
      <button disabled={pending}>Load Task status and review</button>
    </form>
    {result && <div className="stack">
      <p>Task operation <strong>{result.executionId}</strong></p>
      <p>Cloud site {result.preview.cloudId} · project {result.preview.projectKey} ({result.preview.body.fields.project.id})</p>
      <p>Verified issue type Task ({result.preview.body.fields.issuetype.id})</p>
      <p>Summary <strong>{result.preview.body.fields.summary}</strong></p>
      <p>Description {result.preview.body.fields.description.content[0].content[0].text}</p>
      <details><summary>Normalized Jira request</summary><pre>{JSON.stringify(result.preview.body, null, 2)}</pre></details>
      <p role="status">{result.outcome ? outcomes[result.outcome.status] :
        result.approval ? "Approval " + result.approval.status : "Ready to request approval"}</p>
      {result.approval && <p>Approval {result.approval.id} · revision {result.approval.revision}</p>}
      {result.outcome?.status === "confirmed" && <p>Jira issue <strong>{result.outcome.issue.issueKey}</strong></p>}
      {result.executionSettlement === "recovery-required" && <p role="status">Execution settlement is pending. Load Task status to reconcile it.</p>}
      {result.executionSettlement === "settled" && !result.outcome && <p role="status">The proposal is closed. Prepare a new Task to continue.</p>}
      {result.outcome?.status === "operator-review-required" && <p>Check the original operation’s status before proposing another Task.</p>}
      <div className="actions">
        {result.mayRequestApproval && <button disabled={pending} onClick={async () => {
          const next = await update({ operation: "request-jira-task-approval", executionId: result.executionId });
          if (next) setResult(next);
        }}>Request exact Task approval</button>}
        {result.mayReview && <>
          <button disabled={pending} onClick={() => setDecision("approved")}>Approve Jira Task</button>
          <button className="secondary" disabled={pending} onClick={() => setDecision("denied")}>Deny Jira Task</button>
        </>}
        {result.mayDispatch && <button disabled={pending} onClick={async () => {
          const next = await update({ operation: "dispatch-jira-task", executionId: result.executionId });
          if (next) setResult(next);
        }}>Dispatch approved Jira Task</button>}
      </div>
      {decision && result.approval && <Dialog title="Confirm Jira decision" onClose={() => setDecision(undefined)}>
        <p>{result.preview.projectKey} · Task · {result.preview.body.fields.summary}</p>
        <button disabled={pending} onClick={async () => {
          if (!result.approval) return;
          const next = await update({ operation: "resolve-jira-task-approval", executionId: result.executionId,
            resolution: { decision, expectedRevision: result.approval.revision,
              reason: decision === "approved" ? "reviewed" : "insufficient-evidence" } });
          if (next) { setDecision(undefined); setResult(next); }
        }}>Confirm this exact decision</button>
      </Dialog>}
    </div>}
  </section>;
}
