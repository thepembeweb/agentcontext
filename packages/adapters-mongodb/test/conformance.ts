import { expect,it } from "vitest";
import type { ResourceGroup, AuditEvent } from "@agentcontext/domain";
import type { AuditEventRepository } from "@agentcontext/ports";
import { event, group, tenant } from "./fixtures";

export interface Harness {
  save(next: ResourceGroup,event: AuditEvent): Promise<boolean>;
  list(): Promise<ResourceGroup[]>;
  audit: AuditEventRepository;
  close(): Promise<void>;
}
export function conformance(make: () => Promise<Harness>) {
  it("rolls back the group write if the audit identity is already committed",async () => {
    const h = await make();
    try {
      const taken = event("already-used");
      await h.audit.append(taken);
      await expect(h.save(group,taken)).rejects.toThrow();
      expect(await h.list()).toEqual([]);
      expect(await h.audit.listByOrganisation(tenant.organisationId)).toEqual([taken]);
    } finally { await h.close(); }
  });
  it("creates, updates and archives with one audit per winning revision",async () => {
    const h = await make();
    try {
      expect(await h.save(group,event("created"))).toBe(true);
      expect(await h.save(group,event("duplicate"))).toBe(false);
      const next = { ...group,name: "Updated",revision: 2 };
      expect(await h.save(next,event("updated",next))).toBe(true);
      expect(await h.save(next,event("stale",next))).toBe(false);
      const archived = { ...next,revision: 3,status: "archived" as const };
      expect(await h.save(archived,event("archived",archived))).toBe(true);
      expect(await h.save({ ...next,revision: 4 },event("after-archive",{ ...next,revision: 4 }))).toBe(false);
      expect(await h.list()).toEqual([archived]);
      expect((await h.audit.listByOrganisation(tenant.organisationId)).map(e => e.id).sort()).toEqual(["archived","created","updated"]);
    } finally { await h.close(); }
  });
  it("rejects wrong scope and duplicate members without state or audit",async () => {
    const h = await make();
    try {
      expect(await h.save({ ...group,workspaceId: "elsewhere" },event("wrong-scope"))).toBe(false);
      expect(await h.save({ ...group,members: [...group.members,...group.members] },event("invalid"))).toBe(false);
      expect(await h.list()).toEqual([]);
      expect(await h.audit.listByOrganisation(tenant.organisationId)).toEqual([]);
    } finally { await h.close(); }
  });
  it("isolates organisation audits, rejects duplicate event IDs and returns detached records",async () => {
    const h = await make();
    try {
      const a = event("audit");
      await h.audit.append(a);
      await expect(h.audit.append(a)).rejects.toThrow();
      expect(await h.audit.listByOrganisation("other")).toEqual([]);
      const items = await h.audit.listByOrganisation(tenant.organisationId);
      expect(items).toEqual([a]);
      items[0]!.metadata.correlationId = "modified";
      expect(await h.audit.listByOrganisation(tenant.organisationId)).toEqual([a]);
    } finally { await h.close(); }
  });
}
