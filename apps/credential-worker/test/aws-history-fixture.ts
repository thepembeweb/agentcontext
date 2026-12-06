import { z } from "zod";
import { applyMigrations, MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { clock } from "./fixture";

const password = z.string().regex(/^[a-f0-9]{64}$/u);
const isolatedReplica = z.object({
  port: z.number().int().min(1024).max(65535),
  database: z.string().regex(/^ac_m68e_history_[a-f0-9]{32}$/u),
  admin: password,ordinary: password,protectedWorker: password
}).strict();

/** Supplied only by the existing authenticated replica-set isolation harness. */
export async function openAwsHistoryReplica(input: string | undefined) {
  if (!input) return undefined;
  const { port,database,admin,ordinary,protectedWorker } = isolatedReplica.parse(JSON.parse(input));
  const open = async (user: string,key: string,authSource: string) => {
    const opened = await MongoInfrastructure.open({
      uri: "mongodb://"+user+":"+key+"@127.0.0.1:"+port+"/?directConnection=true&authSource="+authSource+"&monitorCommands=true",
      database,environment: "test",retries: 8
    });
    const pending = new Map<number,string>();
    opened.db.client.on("commandStarted",({ requestId,commandName,command }) => {
      const collection = command[commandName];
      pending.set(requestId,typeof collection === "string" ? collection : commandName);
    });
    opened.db.client.on("commandSucceeded",({ requestId }) => pending.delete(requestId));
    opened.db.client.on("commandFailed",({ requestId,commandName,failure }) => {
      if ("code" in failure && failure.code === 13) console.info("AWS history role denial",user,commandName,pending.get(requestId));
      pending.delete(requestId);
    });
    return opened;
  };
  const runtime = await open("fixture",admin,"admin");
  let graph: MongoInfrastructure | undefined, worker: MongoInfrastructure | undefined;
  const close = async () => {
    await Promise.all([graph?.close(),worker?.close()]);
    try { await runtime.db.dropDatabase(); } finally { await runtime.close(); }
  };
  try {
    await applyMigrations(runtime,clock);
    graph = await open("aws-acceptance-ordinary",ordinary,database);
    worker = await open("aws-acceptance-protected",protectedWorker,database);
    return { fixture: { runtime,db: runtime.db,database,close },graph,worker };
  } catch (error) { await close(); throw error; }
}
