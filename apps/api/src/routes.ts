import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { apiContract } from "@agentcontext/contracts";

type Operation = keyof typeof apiContract;
type Dispatch = (operation:Operation, request:FastifyRequest, reply:FastifyReply) => Promise<unknown>;

function register(app:FastifyInstance, dispatch:Dispatch, demo:boolean) {
  for (const operation of Object.keys(apiContract) as Operation[]) {
    const route = apiContract[operation];
    if (route.path.startsWith("/api/v1/demo/") !== demo) continue;
    app.route({method:route.method,url:route.path,handler:(request,reply) => dispatch(operation,request,reply)});
  }
}

/** Live hosts supply their own business dependencies. No synthetic adapter is imported here. */
export const registerBusinessRoutes = (app:FastifyInstance, dispatch:Dispatch) => register(app,dispatch,false);
export const registerDemoRoutes = (app:FastifyInstance, dispatch:Dispatch) => register(app,dispatch,true);
export type { Dispatch };
