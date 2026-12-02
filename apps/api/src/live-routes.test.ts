import Fastify from "fastify";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { registerBusinessRoutes } from "./routes";

it("registers business endpoints without installing the demo composition",async () => {
  const app = Fastify();
  const calls:string[] = [];
  registerBusinessRoutes(app,async operation => {calls.push(operation); return {operation};});
  try {
    expect((await app.inject({url:apiContract.listWorkspaces.path})).json()).toEqual({operation:"listWorkspaces"});
    expect((await app.inject({url:apiContract.listTasks.path.replace(":id", "workspace-platform")})).json()).toEqual({operation:"listTasks"});
    for (const route of Object.values(apiContract).filter(route=>route.path.startsWith("/api/v1/demo/"))) {
      expect((await app.inject({method:route.method,url:route.path.replace(":id","healthy"),
        headers:{"x-runtime-mode":"mock"}})).statusCode).toBe(404);
    }
    expect(calls).toEqual(["listWorkspaces", "listTasks"]);
  } finally {await app.close();}
});
