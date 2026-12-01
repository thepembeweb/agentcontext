import {
  authoringContentIssue,
  authoringLimits,
  capabilityIssue,
  missingRequirement,
  requestedToolIds,
  type AuthoringAssessment,
  type AuthoringCommand,
  type AuthoringFacts,
  type AuthoringField,
  type AuthoringKind,
  type AuthoringReply,
  type CompositionSnapshot,
  type SkillDefinition,
  type SkillProposal,
  type VersionedReference
} from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { ExecutionDecoder } from "./execution-service";
import {
  PlatformConflictError,
  PlatformInvalidInputError,
  PlatformNotFoundError,
  type RequestActor
} from "./workspaces";

export interface AuthoringTarget {
  profileId: string;
  versionId: string;
  generation: number;
  base: VersionedReference | null;
}
interface Context {
  profileName: string;
  kind: AuthoringKind;
  snapshot: CompositionSnapshot;
  tools: VersionedReference[];
  base: SkillDefinition | null;
  outputSchema: VersionedReference;
  current(): boolean;
}
export interface AuthoringModelInput {
  operation: "assess" | "generate";
  target: AuthoringKind;
  facts: AuthoringFacts;
  tools: VersionedReference[];
}
export interface AuthoringCall {
  correlationId: string;
  attempts: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  outcome: string;
}
export type AuthoringModel = (
  input: AuthoringModelInput,
  snapshot: CompositionSnapshot,
  sessionId: string,
  callId: string,
  remaining: number,
  current: () => boolean
) => Promise<{ reply: AuthoringReply | null; accounting: AuthoringCall; tokens: number; diagnostic: string | null }>;
interface Dependencies {
  generation: number;
  clock: Clock;
  ids: IdGenerator;
  model: AuthoringModel;
  proposal: ExecutionDecoder<SkillProposal>;
  context(actor: RequestActor, ws: string, target: AuthoringTarget, candidate: string): Promise<Context>;
  validate(snapshot: CompositionSnapshot, skill: SkillDefinition, actor: RequestActor): Promise<void>;
  publish(
    actor: RequestActor,
    ws: string,
    draft: SkillProposal,
    current: () => boolean,
    id: string,
    attempt: string
  ): Promise<SkillDefinition>;
  reconcile(
    actor: RequestActor,
    ws: string,
    candidate: VersionedReference,
    attempt: string | null
  ): Promise<"published" | "unconfirmed" | "superseded" | "unpublished">;
}
type Status =
  | "collecting"
  | "review"
  | "confirmed"
  | "draft"
  | "validated"
  | "publishing"
  | "unconfirmed"
  | "superseded"
  | "unpublished"
  | "published"
  | "cancelled";
interface View extends AuthoringTarget {
  profileName: string;
  id: string;
  revision: number;
  requirementsRevision: number;
  draftRevision: number | null;
  draftRequirementsRevision: number | null;
  validatedDraftRevision: number | null;
  pendingCorrection: { field: AuthoringField; text: string } | null;
  candidate: VersionedReference;
  expiresAt: string;
  target: AuthoringKind;
  status: Status;
  history: { prompt: string; answer: string }[];
  confirmed: AuthoringFacts;
  assessment: AuthoringAssessment;
  draft: SkillProposal | null;
  published: VersionedReference | null;
  tools: VersionedReference[];
  outputSchema: VersionedReference;
  calls: number;
  turns: number;
  accounting: AuthoringCall[];
  tokens: number;
  diagnostic: string | null;
}
interface Entry {
  owner: string;
  realm: string;
  live(): boolean;
  view: View;
  busy: boolean;
  publicationAttempt: string | null;
}
const empty = (): AuthoringAssessment => ({ proposed: {}, question: null, issue: null });
const conflict = () => new PlatformConflictError("The authoring session changed. Review the current draft.");
const missing = () => new PlatformNotFoundError("Authoring session unavailable.");
const invalid = (message: string): never => {
  throw new PlatformInvalidInputError(message);
};
const owner = (actor: RequestActor, ws: string) => JSON.stringify([actor.organisationId, ws, actor.principalId]);
const same = (a: VersionedReference, b: VersionedReference) => a.id === b.id && a.version === b.version;
const correctedFacts = (facts: AuthoringFacts, field: AuthoringField, text: string): AuthoringFacts => ({
  ...(field === "objective" ? {} : facts),
  [field]: text
});
function recordDraft(view: View, draft: SkillProposal) {
  view.draft = draft;
  view.draftRevision = view.revision;
  view.draftRequirementsRevision = view.requirementsRevision;
  view.validatedDraftRevision = null;
  view.status = "draft";
  view.diagnostic = null;
}

export class SkillAuthoringService {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly d: Dependencies) {}

  private prune() {
    const now = this.d.clock.now().getTime();
    for (const [id, entry] of this.entries) {
      if (!entry.live() || Date.parse(entry.view.expiresAt) <= now) this.entries.delete(id);
    }
  }
  private entry(actor: RequestActor, ws: string, id: string, realm: string) {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.realm !== realm || entry.owner !== owner(actor, ws)) throw missing();
    return entry;
  }
  private receipt(entry: Entry, guard: () => boolean) {
    const revision = entry.view.revision,
      status = entry.view.status;
    const current = () =>
      guard() &&
      entry.live() &&
      entry.view.revision === revision &&
      entry.view.status === status &&
      this.entries.get(entry.view.id) === entry &&
      Date.parse(entry.view.expiresAt) > this.d.clock.now().getTime();
    if (!current()) throw conflict();
    return { data: structuredClone(entry.view), current };
  }
  async start(actor: RequestActor, ws: string, target: AuthoringTarget, session: () => boolean, realm = "internal") {
    const candidate = { id: target.base?.id ?? this.d.ids.next("skill"), version: (target.base?.version ?? 0) + 1 };
    const ctx = await this.d.context(actor, ws, target, candidate.id);
    this.prune();
    if (!session() || !ctx.current() || target.generation !== this.d.generation) throw conflict();
    if (
      this.entries.size >= authoringLimits.sessions ||
      [...this.entries.values()].filter((e) => e.owner === owner(actor, ws)).length >= authoringLimits.perUser
    )
      throw new PlatformConflictError("Close an existing authoring session or wait for its expiry.");
    const base = ctx.base;
    if (
      base &&
      (base.tools.some((t) => !ctx.tools.some((b) => same(t, b))) ||
        base.instructions.length > 8000 ||
        authoringContentIssue([base.name, base.description, base.instructions].join(" ")))
    )
      throw missing();
    const draft: SkillProposal | null = base
      ? {
          skillId: base.id,
          expectedVersion: base.version,
          scope: "user",
          status: "active",
          name: base.name,
          description: base.description,
          instructions: base.instructions,
          tools: base.tools,
          inputSchema: base.inputSchema,
          outputSchema: base.outputSchema ?? ctx.outputSchema
        }
      : null;
    const id = "g" + target.generation + "-" + this.d.ids.next("authoring");
    const view: View = {
      ...structuredClone(target),
      id,
      candidate,
      revision: 0,
      requirementsRevision: 0,
      draftRevision: draft ? 0 : null,
      draftRequirementsRevision: draft ? 0 : null,
      validatedDraftRevision: null,
      pendingCorrection: null,
      target: ctx.kind,
      profileName: ctx.profileName,
      tools: ctx.tools,
      outputSchema: ctx.outputSchema,
      expiresAt: new Date(this.d.clock.now().getTime() + authoringLimits.lifetimeMs).toISOString(),
      calls: 0,
      turns: 0,
      accounting: [],
      history: [],
      tokens: 0,
      assessment: empty(),
      confirmed: base ? { objective: base.description || base.name } : {},
      status: draft ? "draft" : "collecting",
      draft,
      published: null,
      diagnostic: null
    };
    const entry: Entry = { realm, owner: owner(actor, ws), live: session, busy: false, publicationAttempt: null, view };
    this.entries.set(id, entry);
    return this.receipt(entry, ctx.current);
  }
  async read(actor: RequestActor, ws: string, id: string, session: () => boolean, realm = "internal") {
    const entry = this.entry(actor, ws, id, realm);
    const ctx = await this.d.context(actor, ws, entry.view, entry.view.candidate.id);
    return this.receipt(entry, () => session() && ctx.current());
  }
  async change(
    actor: RequestActor,
    ws: string,
    id: string,
    change: { revision: number; command: AuthoringCommand },
    session: () => boolean,
    realm = "internal"
  ) {
    const entry = this.entry(actor, ws, id, realm),
      view = entry.view;
    const ctx = await this.d.context(actor, ws, view, view.candidate.id);
    const current = () =>
      session() &&
      entry.live() &&
      ctx.current() &&
      this.entries.get(id) === entry &&
      Date.parse(view.expiresAt) > this.d.clock.now().getTime();
    const cmd = change.command;
    if (!current() || change.revision !== view.revision || (entry.busy && cmd.kind !== "discard")) throw conflict();
    if (cmd.kind === "discard") {
      if (view.status === "publishing") throw conflict();
      view.status = "cancelled";
      view.draft = null;
      view.draftRevision = view.draftRequirementsRevision = view.validatedDraftRevision = null;
      view.pendingCorrection = null;
      view.history = [];
      view.confirmed = {};
      view.assessment = empty();
      view.revision++;
      const data = structuredClone(view);
      this.entries.delete(id);
      return { data, current: session };
    }
    if (
      ["published", "superseded", "unpublished", "publishing"].includes(view.status) ||
      (view.status === "unconfirmed" && cmd.kind !== "reconcile")
    )
      throw conflict();
    if (
      view.pendingCorrection &&
      !(
        cmd.kind === "applyCorrection" ||
        cmd.kind === "abandonCorrection" ||
        (cmd.kind === "answer" && cmd.field === view.pendingCorrection.field)
      )
    )
      throw conflict();
    entry.busy = true;
    view.revision++;
    try {
      if (cmd.kind === "reconcile") {
        // Also fence a submitted HTTP request that has not yet reached this session.
        if (!["unconfirmed", "validated", "draft"].includes(view.status)) throw conflict();
        view.status = "unconfirmed";
        view.validatedDraftRevision = null;
        const outcome = await this.d.reconcile(actor, ws, view.candidate, entry.publicationAttempt);
        if (!current()) throw conflict();
        view.status = outcome;
        if (outcome === "published") view.published = { ...view.candidate };
      } else if (cmd.kind === "publish") {
        if (
          view.status !== "validated" ||
          !view.draft ||
          view.draftRevision === null ||
          view.validatedDraftRevision !== view.draftRevision ||
          view.draftRequirementsRevision !== view.requirementsRevision
        )
          throw conflict();
        view.status = "draft";
        view.validatedDraftRevision = null;
        await this.validate(actor, ws, view, ctx);
        if (!current()) throw conflict();
        view.status = "publishing";
        const attempt = id + ":" + view.revision;
        entry.publicationAttempt = attempt;
        try {
          const saved = await this.d.publish(
            actor,
            ws,
            view.draft,
            () => current() && view.status === "publishing" && entry.publicationAttempt === attempt,
            view.candidate.id,
            attempt
          );
          view.published = { id: saved.id, version: saved.version };
          view.status = "published";
        } catch (error) {
          view.status = "unconfirmed";
          throw error;
        }
      } else if (cmd.kind === "validate") {
        if (
          !view.draft ||
          view.draftRequirementsRevision !== view.requirementsRevision ||
          !["draft", "validated"].includes(view.status)
        )
          throw conflict();
        view.status = "draft";
        view.validatedDraftRevision = null;
        await this.validate(actor, ws, view, ctx);
        if (!current()) throw conflict();
        view.validatedDraftRevision = view.draftRevision;
        view.status = "validated";
      } else if (cmd.kind === "edit") {
        if (!view.draft || !["draft", "validated", "confirmed"].includes(view.status)) throw conflict();
        const issue = authoringContentIssue(Object.values(cmd.content).join(" "));
        if (issue) invalid(issue);
        recordDraft(view, { ...view.draft, ...cmd.content });
      } else if (cmd.kind === "abandonCorrection" || cmd.kind === "applyCorrection") {
        const pending = view.pendingCorrection;
        if (!pending) throw conflict();
        if (cmd.kind === "applyCorrection") {
          const facts = correctedFacts(view.confirmed, pending.field, pending.text);
          const issue = capabilityIssue(ctx.kind, Object.values(facts).join(" "), ctx.tools);
          if (issue || missingRequirement(ctx.kind, facts))
            invalid(issue ?? "The corrected requirements are incomplete. Revise your answer or retry reassessment.");
          view.confirmed = facts;
          view.requirementsRevision = view.revision;
          view.assessment = empty();
          view.status = "confirmed";
        }
        view.pendingCorrection = null;
        view.diagnostic = null;
      } else if (cmd.kind === "confirm") {
        if (view.status !== "review" || view.assessment.question || view.assessment.issue) throw conflict();
        const confirmed = { ...view.assessment.proposed, ...view.confirmed };
        if (missingRequirement(ctx.kind, confirmed)) invalid("Resolve missing requirements before confirming.");
        view.confirmed = confirmed;
        view.requirementsRevision = view.revision;
        view.assessment = empty();
        view.status = "confirmed";
      } else {
        const generate = cmd.kind === "generate";
        if (
          generate &&
          (!(
            view.status === "confirmed" ||
            (view.draft &&
              !view.assessment.question &&
              !view.assessment.issue &&
              ["draft", "validated"].includes(view.status))
          ) ||
            (view.draft && !cmd.replace))
        )
          throw conflict();
        let facts = view.confirmed;
        const prompt =
          cmd.kind === "answer" && view.assessment.question?.field === cmd.field
            ? view.assessment.question.text
            : cmd.kind === "answer"
              ? "Describe or correct the " + cmd.field + "."
              : "";
        if (cmd.kind === "answer") {
          const issue = authoringContentIssue(cmd.text);
          if (issue) invalid(issue);
          if (view.draft) {
            view.pendingCorrection = { field: cmd.field, text: cmd.text };
            view.validatedDraftRevision = null;
            if (view.status === "validated") view.status = "draft";
            view.diagnostic = "Reassessment incomplete. Retry, apply the correction manually, or abandon it.";
          }
          if (view.turns >= authoringLimits.turns) {
            view.diagnostic =
              "Clarification limit reached. Apply the correction manually, abandon it, or start a new session.";
            if (view.pendingCorrection) return this.receipt(entry, current);
            invalid(view.diagnostic);
          }
          view.turns++;
          view.history = [...view.history.slice(-5), { prompt, answer: cmd.text }];
          facts = correctedFacts(facts, cmd.field, cmd.text);
        }
        const issue = capabilityIssue(ctx.kind, Object.values(facts).join(" "), ctx.tools);
        if (issue && !generate) {
          view.confirmed = facts;
          view.requirementsRevision = view.revision;
          view.pendingCorrection = null;
          view.assessment = { ...empty(), issue };
          view.status = "collecting";
          view.diagnostic = null;
          return this.receipt(entry, current);
        }
        if (view.calls >= authoringLimits.calls || view.tokens >= authoringLimits.tokens) {
          view.diagnostic = view.draft
            ? "Authoring budget exhausted. Apply a pending correction manually, review the earlier draft, or start a new session."
            : "Authoring budget exhausted. Review the captured work or start a new session.";
          if (view.pendingCorrection) return this.receipt(entry, current);
          invalid(view.diagnostic);
        }
        view.calls++;
        const result = await this.d.model(
          { operation: generate ? "generate" : "assess", facts, target: ctx.kind, tools: ctx.tools },
          ctx.snapshot,
          id,
          actor.requestId + "-" + view.calls,
          authoringLimits.tokens - view.tokens,
          current
        );
        view.accounting.push(result.accounting);
        view.tokens = Math.min(authoringLimits.tokens, view.tokens + result.tokens);
        if (!current()) throw conflict();
        if (generate && result.reply?.kind === "draft") {
          const { content, tools } = result.reply;
          const issue = capabilityIssue(ctx.kind, Object.values(content).join(" "), ctx.tools);
          if (issue || tools.some((t) => !ctx.tools.some((b) => same(b, t))))
            invalid(issue ?? "The proposed tool version is unavailable.");
          recordDraft(view, {
            ...content,
            tools,
            outputSchema: ctx.outputSchema,
            status: "active",
            scope: "user",
            skillId: view.base?.id ?? null,
            expectedVersion: view.base?.version ?? 0
          });
        } else if (result.reply?.kind === "assessment") {
          const { proposed, question, issue } = result.reply;
          if (
            authoringContentIssue([...Object.values(proposed), question?.text, question?.suggestion, issue].join(" "))
          )
            invalid("The proposed clarification is unavailable. Review the task.");
          view.confirmed = facts;
          view.requirementsRevision = view.revision;
          view.validatedDraftRevision = null;
          view.pendingCorrection = null;
          view.diagnostic = null;
          view.assessment = {
            proposed,
            question,
            issue: capabilityIssue(ctx.kind, Object.values(facts).join(" "), ctx.tools) ?? issue
          };
          view.status = question || view.assessment.issue ? "collecting" : "review";
        } else view.diagnostic = result.diagnostic ?? "The scripted response was unavailable. Review your request.";
      }
    } finally {
      entry.busy = false;
    }
    return this.read(actor, ws, id, session, realm);
  }
  private async validate(actor: RequestActor, ws: string, view: View, ctx: Context) {
    const parsed = this.d.proposal.safeParse(view.draft);
    if (!parsed.success) throw new PlatformInvalidInputError("Review the draft fields.");
    const p = parsed.data;
    if (!view.base && missingRequirement(ctx.kind, view.confirmed)) invalid("Confirm the missing task requirements.");
    const task = [...Object.values(view.confirmed), p.name, p.description, p.instructions].join(" ");
    const issue = capabilityIssue(ctx.kind, task, ctx.tools);
    if (issue) invalid(issue);
    if (
      p.scope !== "user" ||
      p.skillId !== (view.base?.id ?? null) ||
      p.expectedVersion !== (view.base?.version ?? 0) ||
      p.status !== "active" ||
      !p.outputSchema ||
      !same(p.outputSchema, ctx.outputSchema) ||
      (p.inputSchema &&
        !(ctx.kind === "investigation" && same(p.inputSchema, { id: "schema-investigation-window", version: 1 }))) ||
      requestedToolIds(ctx.kind, task).some((id) => !p.tools.some((t) => t.id === id)) ||
      p.tools.some((t) => !ctx.tools.some((b) => same(t, b)))
    )
      invalid("Review the required capabilities and exact schema versions for this agent.");
    const { scope: _scope, skillId: _id, expectedVersion: _version, ...fields } = p;
    await this.d.validate(
      ctx.snapshot,
      {
        ...fields,
        ...view.candidate,
        scope: { type: "user", organisationId: actor.organisationId, workspaceId: ws, ownerId: actor.principalId },
        createdAt: this.d.clock.now().toISOString(),
        createdBy: actor.principalId
      },
      actor
    );
  }
}
