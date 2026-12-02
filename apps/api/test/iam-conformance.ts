import { expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { apiContract } from "@agentcontext/contracts";

export const email = "operator@example.test", password = "Synthetic-owner-demo-2026";
export function credentials(response: { headers: { "set-cookie"?: string | string[] | undefined }; body: string }) {
  const cookies = response.headers["set-cookie"];
  const session = (Array.isArray(cookies) ? cookies : [cookies]).find(c => c?.startsWith("agentcontext_session="));
  expect(session).toContain("HttpOnly");
  expect(session).toContain("SameSite=Strict");
  return { cookie: session!.split(";")[0]!, "x-csrf-token": apiContract.login.responses[200].parse(JSON.parse(response.body)).data.csrfToken };
}
export async function login(app: FastifyInstance,address = email,secret = password) {
  const response = await app.inject({ method: "POST",url: apiContract.login.path,payload: { email: address,password: secret } });
  expect(response.statusCode,response.body).toBe(200);
  return credentials(response);
}
export async function iamConformance(app: FastifyInstance) {
  const headers = await login(app,email.toUpperCase());
  const created = await app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,payload: { type: "knowledge",name: "IAM conformance",description: "" } });
  expect(created.statusCode,created.body).toBe(201);
  const ws = apiContract.createWorkspace.responses[201].parse(created.json()).data.id;
  const members = "/api/v1/workspaces/"+ws+"/members";
  const add = { method: "POST" as const,url: members,headers,payload: { email: "member@example.test",role: "viewer" } };
  const provision = await app.inject(add);
  expect(provision.statusCode,provision.body).toBe(201);
  const first = apiContract.addMember.responses[201].parse(provision.json()).data;
  expect(first.user.mustChangePassword).toBe(true);
  const restricted = await login(app,first.user.email,first.temporaryPassword);
  expect((await app.inject({ method: "GET",url: "/api/v1/users",headers: restricted })).statusCode).toBe(403);
  const rotate = await app.inject({ method: "POST",url: apiContract.changePassword.path,headers: restricted,
    payload: { currentPassword: first.temporaryPassword,newPassword: "Synthetic-member-replacement" } });
  expect(rotate.statusCode,rotate.body).toBe(200);
  const active = credentials(rotate);
  expect((await app.inject({ method: "GET",url: apiContract.currentUser.path,headers: restricted })).statusCode).toBe(401);
  expect((await app.inject({ method: "DELETE",url: members+"/"+first.membership.id,headers })).statusCode).toBe(204);
  const listed = await app.inject({ method: "GET",url: members,headers });
  expect(listed.statusCode).toBe(200);
  expect(apiContract.listMembers.responses[200].parse(listed.json()).data.some(item => item.membership.id === first.membership.id)).toBe(false);
  const restored = await app.inject(add);
  expect(restored.statusCode,restored.body).toBe(201);
  const second = apiContract.addMember.responses[201].parse(restored.json()).data;
  expect(second.membership.id).toBe(first.membership.id);
  expect(second.user.id).toBe(first.user.id);
  expect(second.temporaryPassword).toBeUndefined();
  const resetUrl = "/api/v1/users/"+first.user.id+"/reset-credentials";
  expect((await app.inject({ method: "POST",url: resetUrl,headers: active,payload: {} })).statusCode).toBe(403);
  const reset = await app.inject({ method: "POST",url: resetUrl,headers,payload: {} });
  expect(reset.statusCode,reset.body).toBe(200);
  expect((await app.inject({ method: "GET",url: apiContract.currentUser.path,headers: active })).statusCode).toBe(401);
  const resetPassword = apiContract.resetUserCredentials.responses[200].parse(reset.json()).data.temporaryPassword;
  const updated = await login(app,first.user.email,resetPassword);
  const me = await app.inject({ method: "GET",url: apiContract.currentUser.path,headers: updated });
  expect(apiContract.currentUser.responses[200].parse(me.json()).data.mustChangePassword).toBe(true);
  return { headers,ws,user: first.user.id,membership: first.membership.id };
}
