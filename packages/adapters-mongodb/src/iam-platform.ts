import type { AuditEvent, ResourceGrant, User, WorkspaceMembership, WorkspaceRole } from "@agentcontext/domain";
import type { MembershipRepository, PlatformTransactions, PlatformWriteResult, ResourceGrantRepository, UserTransactions, WorkspaceDirectory } from "@agentcontext/ports";
import { IamState, usable, type ChangeScope } from "./iam-state";
import { advanceWorkspaceRevision, appendAudit } from "./records";
import { decode, fingerprint } from "./schema";
import { fail } from "./errors";
import { invalidateSelfApprovals } from "./knowledge-policy";

export class IamPlatform implements PlatformTransactions, UserTransactions {
  constructor(readonly state: IamState) {}
  private get org() { return this.state.organisationId; }
  private get tx() { return this.state.tx; }
  readonly workspaces: WorkspaceDirectory = {
    findById: id => this.state.workspace(id),
    listByOrganisation: async id => {
      if (id !== this.org) return [];
      const rows = await this.state.list("iam_workspaces",{});
      return Promise.all(rows.map(async row => await this.state.workspace(row.id) ?? fail("invalid_record")));
    }
  };
  readonly memberships: MembershipRepository = {
    findByWorkspaceAndUser: async (workspaceId,userId) => {
      const row = await this.state.one("iam_memberships",{ workspaceId,userId });
      if (!row) return null;
      const { organisationId: _o,schemaVersion: _v,...member } = row;
      return member;
    },
    listByWorkspace: async workspaceId => (await this.state.list("iam_memberships",{ workspaceId,status: "active" }))
      .map(({ organisationId: _o,schemaVersion: _v,...m }) => m)
  };
  readonly grants: ResourceGrantRepository = {
    listByWorkspace: async workspaceId => (await this.state.list("iam_grants",{ workspaceId })).map(g => g.value)
  };
  private async current(expected: number | null) {
    if (expected === null || expected !== await this.state.revision()) fail("conflict");
  }
  private async finish(events: readonly AuditEvent[], scope: ChangeScope, result: "created" | "updated") {
    const event = events[0] ?? fail("invalid_input");
    if (event.workspaceId) {
      const mode = await this.state.one("workspace_modes",{ workspaceId: event.workspaceId }) ?? fail("invalid_record");
      await advanceWorkspaceRevision(this.tx,mode,"authorityRevision",mode.authorityRevision);
    }
    for (const item of events) {
      if (item.organisationId !== this.org || item.workspaceId !== event.workspaceId || item.outcome !== "success") fail("invalid_input");
      await appendAudit(this.tx,item);
    }
    await this.state.change(event,scope);
    return result;
  }
  private async anotherOwner(workspaceId: string, userId: string) {
    const owners = await this.state.list("iam_memberships",{ workspaceId,role: "owner",status: "active",userId: { $ne: userId } });
    for (const owner of owners) {
      const other = await this.state.one("iam_accounts",{ id: owner.userId });
      if (other && usable(other)) return true;
    }
    return false;
  }
  createWorkspace: PlatformTransactions["createWorkspace"] = async (w,owner,events,revision) => {
    await this.current(revision);
    if (w.organisationId !== this.org || owner.workspaceId !== w.id || owner.userId !== w.createdBy || owner.role !== "owner" ||
        owner.status !== "active") fail("invalid_input");
    const { connectorAccessMode: mode,status,...metadata } = w;
    const nameKey = w.name.toLowerCase();
    if (await this.state.one("iam_workspaces",{ nameKey })) return "conflict";
    await this.state.insert("iam_workspaces",{ ...metadata,nameKey,schemaVersion: 1 });
    await this.state.insert("workspace_modes",{ organisationId: this.org,workspaceId: w.id,schemaVersion: 1,
      mode,status,revision: 1,authorityRevision: 1,dependencyRevision: 1,generation: 1,fence: 1 });
    await this.state.insert("iam_memberships",{ ...owner,organisationId: this.org,schemaVersion: 1 });
    return this.finish(events,{ principalId: owner.userId },"created");
  };
  updateWorkspace: PlatformTransactions["updateWorkspace"] = async (w,previous,event,revision) => {
    await this.current(revision);
    const stored = await this.state.workspace(w.id);
    if (!stored || stored.organisationId !== this.org) return "not_found";
    if (fingerprint(stored) !== fingerprint(previous) || stored.status !== "active") return "conflict";
    const nameKey = w.name.toLowerCase();
    if (await this.state.one("iam_workspaces",{ id: { $ne: w.id },nameKey })) return "conflict";
    const { status,connectorAccessMode: mode,...metadata } = w;
    const filter = { organisationId: this.org, workspaceId: w.id };
    if (mode !== stored.connectorAccessMode) {
      for (const name of ["connector_activations","source_bindings","profile_bindings","resource_groups"] as const) {
        if (await this.tx.collection(name).count(filter,1)) return "conflict";
      }
    }
    const old = await this.state.one("workspace_modes",filter) ?? fail("invalid_record");
    const updated = decode("workspace_modes",{ ...old,status,mode,revision: old.revision+1 });
    await this.tx.collection("workspace_modes").replaceOne(filter,updated);
    await this.tx.collection("iam_workspaces").replaceOne({ organisationId: this.org,id: w.id },
      decode("iam_workspaces",{ ...metadata,nameKey,schemaVersion: 1 }));
    return this.finish([event],{},"updated");
  };
  updateWorkspacePublicationPolicy: PlatformTransactions["updateWorkspacePublicationPolicy"] = async (id,previous,next,event,revision) => {
    const w = await this.state.workspace(id);
    if (!w || w.type !== "knowledge") return "not_found";
    if (w.publicationPolicy !== previous) return "conflict";
    const result = await this.updateWorkspace({ ...w,publicationPolicy: next,updatedAt: event.timestamp },w,event,revision);
    if (result === "updated" && next === "require-independent-reviewer") await invalidateSelfApprovals(this.state,event);
    return result;
  };
  updateConnectorPolicy: PlatformTransactions["updateConnectorPolicy"] = async (id,previous,next,event,revision,change,current) => {
    await this.current(revision);
    const org = await this.state.organisation();
    if (!org || org.id !== id) return "not_found";
    const policy = org.connectorPolicy;
    if (current?.() === false || policy.allowIndependentConnectors !== previous ||
        (change && change.expectedRevision !== (policy.revision ?? 0))) return "conflict";
    const connectorPolicy = { ...policy,allowIndependentConnectors: next,...((change || policy.revision) && { revision: (policy.revision ?? 0)+1 }),
      ...(change?.restrictions && { restrictions: change.restrictions }),
      ...(change?.allowIndependentJiraTaskCreation !== undefined && { allowIndependentJiraTaskCreation: change.allowIndependentJiraTaskCreation }) };
    await this.tx.collection("iam_organisations").updateOne({ id },{ $set: { connectorPolicy,updatedAt: event.timestamp } });
    return this.finish([event],{ connectorPolicyChange: { previous: policy,next: connectorPolicy } },"updated");
  };
  updateOrganisationPublicationPolicy: PlatformTransactions["updateOrganisationPublicationPolicy"] = async (id,previous,next,event,revision) => {
    await this.current(revision);
    const org = await this.state.organisation();
    if (!org || org.id !== id) return "not_found";
    if (org.publicationPolicy.requireIndependentReview !== previous) return "conflict";
    if (next) await invalidateSelfApprovals(this.state,event);
    await this.tx.collection("iam_organisations").updateOne({ id },{ $set: { publicationPolicy: { requireIndependentReview: next },updatedAt: event.timestamp } });
    return this.finish([event],{},"updated");
  };
  addMember: PlatformTransactions["addMember"] = async (member,account,events,revision) => {
    await this.current(revision);
    const { workspaceId,userId } = member;
    if ((await this.state.workspace(workspaceId))?.status !== "active") return "archived";
    const old = await this.memberships.findByWorkspaceAndUser(workspaceId,userId);
    if (old && (old.status !== "removed" || old.id !== member.id || old.createdAt !== member.createdAt || old.createdBy !== member.createdBy || account)) return "conflict";
    if (account) {
      if (account.user.id !== userId || account.user.organisationRole !== "organisation-member") fail("invalid_input");
      await this.state.insertAccount(account);
    } else if (!await this.state.one("iam_accounts",{ id: userId })) return "not_found";
    const row = decode("iam_memberships",{ ...member,organisationId: this.org,schemaVersion: 1 });
    if (old) await this.tx.collection("iam_memberships").replaceOne({ organisationId: this.org,workspaceId,userId },row);
    else await this.state.insert("iam_memberships",row);
    return this.finish(events,{ principalId: userId,nextRole: member.role },"created");
  };
  private async memberChange(workspaceId: string,id: string,role: WorkspaceRole | null,now: Date,event: AuditEvent,rev: number | null): Promise<PlatformWriteResult> {
    await this.current(rev);
    if ((await this.state.workspace(workspaceId))?.status !== "active") return "archived";
    const member = await this.state.one("iam_memberships",{ workspaceId,id,status: "active" });
    if (!member) return "not_found";
    const user = await this.state.one("iam_accounts",{ id: member.userId }) ?? fail("invalid_record");
    if (role !== "owner" && member.role === "owner" && usable(user) && !await this.anotherOwner(workspaceId,user.id)) return "last_owner";
    const update: Partial<WorkspaceMembership> = role ? { role } : { status: "removed" };
    await this.tx.collection("iam_memberships").updateOne({ organisationId: this.org,workspaceId,id },{ $set: { ...update,updatedAt: now.toISOString() } });
    return this.finish([event],{ principalId: user.id,previousRole: member.role,...(role && { nextRole: role }) },"updated");
  }
  changeMemberRole: PlatformTransactions["changeMemberRole"] = (...args) => this.memberChange(...args);
  removeMember: PlatformTransactions["removeMember"] = (ws,id,now,event,rev) => this.memberChange(ws,id,null,now,event,rev);
  private grantScope(g: ResourceGrant) {
    return { ...(g.subjectType === "user" ? { principalId: g.subjectId } : { subjectRole: g.subjectId }),
      resourceType: g.resourceType,resourceId: g.resourceId,actions: g.actions,grantEffect: g.effect,grantExpiresAt: g.expiresAt };
  }
  addGrant: PlatformTransactions["addGrant"] = async (g,event,revision) => {
    await this.current(revision);
    if ((await this.state.workspace(g.workspaceId))?.status !== "active") return "archived";
    if (g.subjectType === "user" && (await this.memberships.findByWorkspaceAndUser(g.workspaceId,g.subjectId))?.status !== "active") return "not_found";
    const grants = await this.state.list("iam_grants",{ workspaceId: g.workspaceId,"value.resourceType": g.resourceType,
      "value.resourceId": g.resourceId,"value.effect": g.effect,"value.subjectType": g.subjectType,"value.subjectId": g.subjectId });
    if (grants.some(existing => fingerprint([...existing.value.actions].sort()) === fingerprint([...g.actions].sort()))) return "conflict";
    await this.state.insert("iam_grants",{ organisationId: this.org,workspaceId: g.workspaceId,id: g.id,schemaVersion: 1,value: g });
    return this.finish([event],this.grantScope(g),"created");
  };
  removeGrant: PlatformTransactions["removeGrant"] = async (workspaceId,id,event,revision) => {
    await this.current(revision);
    const filter = { organisationId: this.org,workspaceId,id };
    const grant = await this.state.one("iam_grants",filter);
    if (!grant) return "not_found";
    await this.tx.collection("iam_grants").deleteOne(filter);
    return this.finish([event],this.grantScope(grant.value),"updated");
  };
  private async preservesOwners(previous: User,updated: User) {
    if (!usable(previous)) return true;
    if (previous.organisationRole === "organisation-owner" && (!usable(updated) || updated.organisationRole !== previous.organisationRole)) {
      if (!await this.state.one("iam_accounts",{ id: { $ne: previous.id },organisationRole: "organisation-owner",status: "active",mustChangePassword: false })) return false;
    }
    if (!usable(updated)) {
      for (const m of await this.state.list("iam_memberships",{ userId: previous.id,role: "owner",status: "active" })) {
        if ((await this.state.workspace(m.workspaceId))?.status === "active" && !await this.anotherOwner(m.workspaceId,previous.id)) return false;
      }
    }
    return true;
  }
  updateUser: UserTransactions["updateUser"] = async (previous,updated,hash,revoke,now,event,revision) => {
    await this.current(revision);
    const account = await this.state.account({ id: previous.id });
    if (!account) return "not_found";
    if (fingerprint(account.user) !== fingerprint(previous)) return "conflict";
    if (previous.id !== updated.id || updated.organisationId !== this.org || previous.email !== updated.email) fail("invalid_input");
    if (!await this.preservesOwners(previous,updated)) return "last_owner";
    if (hash) await this.state.credential(previous.id,hash,now,account.credential.credentialVersion);
    if (revoke) await this.state.revokeAll(previous.id,now);
    await this.tx.collection("iam_accounts").replaceOne({ organisationId: this.org,id: previous.id },decode("iam_accounts",{ ...updated,schemaVersion: 1 }));
    return this.finish([event],{ principalId: previous.id },"updated");
  };
}
