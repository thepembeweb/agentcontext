import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { TaskConfigurationDetails } from "./task-configuration";
import { taskPreconditions,type Task } from "./task-replacement";
import { useCommand } from "./triggers";

type Review = Awaited<ReturnType<AgentContextApiClient["reviewTaskBackground"]>>;
type Props = { client: AgentContextApiClient; ws: string; task: Task; current(): boolean; refresh(): void };

export function TaskBackgroundConsent({ client,ws,task,current,refresh }: Props) {
  const [expiry,setExpiry] = useState("");
  const [publicKey,setPublicKey] = useState("");
  const [review,setReview] = useState<Review>();
  const [endpoint,setEndpoint] = useState<string>();
  const command = useCommand(() => {}, "Background consent unavailable. Check current task and connector access.");
  const background = task.background;
  if (!background) return null;
  const terminal = task.status === "completed" || task.status === "cancelled";
  const exactReview = review?.expectedRevision === task.revision && review.expectedVersionId === task.currentVersionId &&
    review.generation === task.generation ? review : undefined;
  const reviewedTarget = exactReview?.scope[0];
  const expires = Date.parse(expiry);
  const webhook = task.version?.configuration.trigger.schedule.kind === "webhook";

  function inspect() {
    if (!current() || !Number.isFinite(expires)) return;
    void command.submit(async signal => {
      const next = await client.reviewTaskBackground(ws,task.id,{ ...taskPreconditions(task),expiresAt: new Date(expires).toISOString(),
        ...(webhook && { webhookPublicKey: publicKey }) },signal);
      if (!signal.aborted) setReview(next);
    });
  }

  function confirm() {
    if (!current() || !exactReview) return;
    const { expiresAt,webhookPublicKey,reviewedDigest } = exactReview;
    void command.submit(async signal => {
      const receipt = await client.confirmTaskBackground(ws,task.id,{ ...taskPreconditions(task),expiresAt,reviewedDigest,confirmed: true,
        ...(webhookPublicKey && { webhookPublicKey }) },signal);
      if (signal.aborted) return;
      if (receipt.webhookEndpointId && task.version) {
        const { workspaceId,triggerId } = task;
        const [workspace,trigger,endpoint] = [workspaceId,triggerId,receipt.webhookEndpointId].map(encodeURIComponent);
        setEndpoint(`/api/v1/background/workspaces/${workspace}/triggers/${trigger}/endpoints/${endpoint}/events`);
      }
      setReview(undefined);
      refresh();
    });
  }

  function revoke() {
    if (!current()) return;
    void command.submit(async signal => {
      await client.revokeTaskBackground(ws,task.id,taskPreconditions(task),signal);
      if (signal.aborted) return;
      setEndpoint(undefined);
      setReview(undefined);
      refresh();
    });
  }

  return <section className="card stack" aria-label="Background execution consent">
    <h3>Background execution consent</h3>
    <dl className="task-details">
      <dt>Consent</dt><dd>{background.status.replaceAll("-"," ")}</dd>
      <dt>Execution principal</dt><dd>{background.revision ? task.executionPrincipalId : "Awaiting owner consent"}</dd>
      <dt>Expires (UTC)</dt><dd>{background.expiresAt ?? "—"}</dd>
    </dl>
    {endpoint && background.status === "active" && <p>Signed event endpoint <code>{endpoint}</code></p>}
    {!terminal && task.version && current() && (exactReview ? <div className="stack">
      <h4>Confirm this task version</h4>
      <p>{exactReview.configuration.name} · {exactReview.expectedVersionId} · Expires {exactReview.expiresAt}</p>
      {reviewedTarget?.region && <TaskConfigurationDetails configuration={exactReview.configuration}
        composition={exactReview.composition} scope={{ connectorId: reviewedTarget.connectorId,
          resource: reviewedTarget.providerResourceId,region: reviewedTarget.region }}
        effectiveBudgets={exactReview.effectiveBudgets} privateSkill={task.version.privateSkill}
        question={exactReview.configuration.trigger.investigation.question} procedure={exactReview.configuration.instructions}
        nextRunAt={task.nextRunAt} mode="durable" agentName={exactReview.composition.agentProfileId} />}
      <ul>{exactReview.scope.map(binding => <li key={binding.consentId}>
        {binding.connectorId} · {binding.capability} · {binding.providerResourceId} · {binding.region}
      </li>)}</ul>
      <div className="actions">
        <button type="button" disabled={command.busy} onClick={confirm}>Authorize background execution</button>
        <button type="button" className="quiet" disabled={command.busy} onClick={() => setReview(undefined)}>Discard review</button>
      </div>
    </div> : <div className="stack">
      <label>Consent expiry (local time)<input type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
      {webhook && <label>Ed25519 public verification key<input value={publicKey} maxLength={43} onChange={e => setPublicKey(e.target.value)} /></label>}
      <div className="actions">
        <button type="button" className="secondary" disabled={command.busy || !expiry || webhook && publicKey.length !== 43} onClick={inspect}>Review background scope</button>
        {background.revision && background.status !== "revoked" && <button type="button" className="quiet" disabled={command.busy} onClick={revoke}>Withdraw consent</button>}
      </div>
    </div>)}
    {command.error && <p role="alert">{command.error}</p>}
  </section>;
}
