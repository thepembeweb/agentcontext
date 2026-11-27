import { describe, expect, it } from "vitest";
import {
  AddMemberInput, ChangePasswordInput, CreateWorkspaceInput, LoginInput, ResourceGrantDto, SessionDto, UserDto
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
