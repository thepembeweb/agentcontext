import { describe, expect, it } from "vitest";
import { GrantablePermissions, ResourcePermissionMap, ResourceTypes, governanceProviders } from "@agentcontext/domain";
import { ConnectorRestrictionsDto } from "./connector-governance";
import { apiContract } from "./index";
import {
  AddMemberInput, ChangePasswordInput, CreateGrantInput, CreateWorkspaceInput, LoginInput, ResourceGrantDto, SessionDto, UserDto
} from "./identity";

const timestamp = "2026-01-01T00:00:00.000Z";

describe("identity DTOs", () => {
  it("rejects credential fields in public user and session envelopes", () => {
    const user = {
      id: "user", organisationId: "org", organisationRole: "organisation-member",
      email: "user@example.test", displayName: "User", status: "active", mustChangePassword: false,
      createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
    };
    const session = {
      id: "session", userId: "user", createdAt: timestamp, expiresAt: timestamp,
      lastActivityAt: timestamp, revokedAt: null
    };
    expect(UserDto.safeParse(user).success).toBe(true);
    expect(UserDto.safeParse({ ...user, passwordHash: "secret" }).success).toBe(false);
    expect(SessionDto.safeParse(session).success).toBe(true);
    expect(SessionDto.safeParse({ ...session, secretHash: "secret" }).success).toBe(false);
    expect(SessionDto.safeParse({ ...session, csrfSecretHash: "secret" }).success).toBe(false);
  });

  it("does not accept administrative actions in resource grants", () => {
    const grant = {
      id: "grant", workspaceId: "workspace", resourceType: "agent", resourceId: "agent",
      subjectType: "user", subjectId: "user", actions: ["permission:manage"], effect: "allow",
      createdBy: "owner", createdAt: timestamp, expiresAt: null
    };
    expect(ResourceGrantDto.safeParse(grant).success).toBe(false);
    expect(ResourceGrantDto.safeParse({ ...grant, actions: ["agent:read"] }).success).toBe(true);
    expect(ResourceGrantDto.safeParse({ ...grant, actions: ["knowledge:read"] }).success).toBe(false);
    expect(ResourceGrantDto.safeParse({ ...grant, actions: ["agent:read", "agent:read"] }).success).toBe(false);
    expect(ResourceGrantDto.safeParse({ ...grant, actions: ["agent:read"], subjectType: "workspace-role", subjectId: "admin" }).success).toBe(false);
  });

  it("validates authentication, workspace, and membership inputs without accepting extra fields", () => {
    expect(LoginInput.safeParse({ email: " user@example.test ", password: "synthetic-password" }).success).toBe(true);
    expect(LoginInput.safeParse({ email: "invalid", password: "synthetic-password" }).success).toBe(false);
    expect(LoginInput.safeParse({ email: "user@example.test", password: "synthetic-password", role: "owner" }).success).toBe(false);
    expect(ChangePasswordInput.safeParse({ currentPassword: "synthetic-password", newPassword: "synthetic-password" }).success).toBe(false);
    expect(ChangePasswordInput.safeParse({ currentPassword: "old", newPassword: "short" }).success).toBe(false);
    expect(CreateWorkspaceInput.safeParse({ name: " ", description: "", type: "agent" }).success).toBe(false);
    expect(CreateWorkspaceInput.safeParse({ name: "Workspace", description: "", type: "unknown" }).success).toBe(false);
    expect(CreateWorkspaceInput.safeParse({ name: "Workspace", description: "", type: "knowledge", connectorAccessMode: "independent" }).success).toBe(true);
    expect(CreateWorkspaceInput.safeParse({ name: "Workspace", description: "", type: "knowledge", connectorAccessMode: "mixed" }).success).toBe(false);
    expect(AddMemberInput.safeParse({ email: "user@example.test", role: "owner" }).success).toBe(true);
    expect(AddMemberInput.safeParse({ email: "user@example.test", role: "organisation-owner" }).success).toBe(false);
  });
});

describe("external grant actions", () => {
  const max = Math.max(...Object.values(ResourcePermissionMap).map(actions => actions.length));
  const resourceType = ResourceTypes.find(type => ResourcePermissionMap[type].length === max)!;
  const actions = [...ResourcePermissionMap[resourceType]];
  const grant = { resourceType, resourceId: "resource", subjectType: "user", subjectId: "user",
    effect: "allow", expiresAt: null, actions };
  const dto = { ...grant, id: "grant", workspaceId: "workspace", createdBy: "user", createdAt: timestamp };

  it("ZOD-R01 accepts the largest valid permission set in requests and responses", () => {
    expect(CreateGrantInput.parse(grant)).toEqual(grant);
    expect(ResourceGrantDto.parse(dto)).toEqual(dto);
  });

  it.each([
    ["ZOD-R02 above the catalogue maximum", [...actions, actions[0]]],
    ["ZOD-R03 large array", Array.from({ length: 4096 }, () => actions[0])],
    ["ZOD-R04 duplicate action", [actions[0], actions[0]]],
    ["ZOD-R05 action for another resource type", [GrantablePermissions.find(action => !actions.includes(action))]],
    ["ZOD-R06 empty actions", []]
  ])("rejects %s in both contracts", (_name, candidate) => {
    expect(CreateGrantInput.safeParse({ ...grant, actions: candidate }).success).toBe(false);
    expect(ResourceGrantDto.safeParse({ ...dto, actions: candidate }).success).toBe(false);
  });


  it("checks the action array length before examining entries", () => {
    const oversized = [...actions, actions[0]];
    const element = Object.defineProperty(oversized, 0, {
      get() { throw new Error("Element parsing must be skipped"); }
    });
    for (const result of [CreateGrantInput.safeParse({ ...grant, actions: element }),
      ResourceGrantDto.safeParse({ ...dto, actions: element })]) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues).toMatchObject([{ code: "too_big", path: ["actions"], maximum: max }]);
    }
  });

  it("ZOD-R07 and ZOD-R10 preserve existing valid grant requests through the API contract", () => {
    const request = { ...grant, resourceType: "agent", actions: ["agent:read"] };
    expect(apiContract.createResourceGrant.body.parse(request)).toEqual(request);
  });

  it("ZOD-R08 and ZOD-R09 enforce the nested connector governance catalogue limit", () => {
    const { allowedProviders } = ConnectorRestrictionsDto.shape;
    const providers = [...governanceProviders];
    expect(allowedProviders.parse(providers)).toEqual(providers);
    expect(allowedProviders.safeParse([...providers, providers[0]]).success).toBe(false);
  });
});
