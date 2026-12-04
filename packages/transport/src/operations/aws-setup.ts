import { apiContract, AwsSetupListQuery } from "@agentcontext/contracts";
import type { AwsSetupArtifact, AwsSetupChange, AwsSetupCreate, AwsSetupPage, AwsSetupParameters, AwsSetupStatus } from "@agentcontext/contracts";
import { PlatformNotFoundError } from "@agentcontext/application";
import type { z } from "zod";
import type { Handler, TransportRequest } from "../index";
import { invalid, parseBody, requireOrigin } from "../validation";

export interface AwsSetupService<Actor> {
  list(actor: Actor, query: z.infer<typeof AwsSetupListQuery>): Promise<z.infer<typeof AwsSetupPage>>;
  create(actor: Actor, input: z.infer<typeof AwsSetupCreate>): Promise<z.infer<typeof AwsSetupStatus>>;
  inspect(actor: Actor, id: string): Promise<z.infer<typeof AwsSetupStatus>>;
  change(actor: Actor, id: string, input: z.infer<typeof AwsSetupChange>): Promise<z.infer<typeof AwsSetupStatus>>;
  template(actor: Actor, id: string, revision: number): Promise<z.infer<typeof AwsSetupArtifact>>;
  parameters(actor: Actor, id: string, revision: number): Promise<z.infer<typeof AwsSetupParameters>>;
}

function capture<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid();
}

export function awsSetupOperations<Actor>(resolve?: (request: TransportRequest, write: boolean) => Promise<{
  actor: Actor; service: AwsSetupService<Actor>; current?: () => boolean;
}>) {
  const operation = <T>(status: number, write: boolean, parse: (request: TransportRequest) => T,
    execute: (service: AwsSetupService<Actor>, actor: Actor, input: T) => Promise<unknown>): Handler => async request => {
    if (!resolve) throw new PlatformNotFoundError("AWS connector setup is unavailable");
    requireOrigin(request);
    const input = parse(request);
    const { actor,service,current } = await resolve(request,write);
    return { status,body: { data: await execute(service,actor,input) },...(current && { sessionCurrent: current }) };
  };
  const id = (request: TransportRequest) => capture(apiContract.inspectManagedAwsSetup.pathParams,request.params).connectorId;
  const exact = (request: TransportRequest) => ({ id: id(request),
    revision: capture(apiContract.readManagedAwsTemplate.body,parseBody(request.body)).expectedRevision });
  return {
    listManagedAwsSetups: operation(200,false,request => capture(AwsSetupListQuery,request.query ?? {}),(s,a,q) => s.list(a,q)),
    createManagedAwsSetup: operation(201,true,request => capture(apiContract.createManagedAwsSetup.body,parseBody(request.body)),(s,a,b) => s.create(a,b)),
    inspectManagedAwsSetup: operation(200,false,id,(s,a,key) => s.inspect(a,key)),
    changeManagedAwsSetup: operation(200,true,request => ({ id: id(request),
      command: capture(apiContract.changeManagedAwsSetup.body,parseBody(request.body)) }),(s,a,b) => s.change(a,b.id,b.command)),
    readManagedAwsTemplate: operation(200,true,exact,(s,a,b) => s.template(a,b.id,b.revision)),
    readManagedAwsParameters: operation(200,true,exact,(s,a,b) => s.parameters(a,b.id,b.revision))
  };
}
