import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { apiContract } from "@agentcontext/contracts";
import { isGitHubManagementOperation } from "@agentcontext/transport";

type Operation = keyof typeof apiContract;
type Dispatch = (operation:Operation, request:FastifyRequest, reply:FastifyReply) => Promise<unknown>;

function register(app:FastifyInstance, dispatch:Dispatch, demo:boolean, fixtureGitHub = false, qa = false) {
  for (const operation of Object.keys(apiContract) as Operation[]) {
    if (!fixtureGitHub && isGitHubManagementOperation(operation)) continue;
    if (operation === "getQaFixtureContext" && !qa) continue;
    const route = apiContract[operation];
    if (route.path.startsWith("/api/v1/demo/") !== demo) continue;
    app.route({method:route.method,url:route.path,handler:(request,reply) => dispatch(operation,request,reply)});
  }
}

/** Live hosts supply their own business dependencies. No synthetic adapter is imported here. */
export const registerBusinessRoutes = (app:FastifyInstance, dispatch:Dispatch, fixtureGitHub = false) => register(app,dispatch,false,fixtureGitHub);
export const registerDemoRoutes = (app:FastifyInstance, dispatch:Dispatch, qa = false) => register(app,dispatch,true,false,qa);
export type { Dispatch };
