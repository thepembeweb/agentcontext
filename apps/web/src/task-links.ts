import { TriggerIdDto } from "@agentcontext/contracts";

export type TaskLink =
  | { kind: "task"; ws: string; id: string; generation: number; run?: string | undefined }
  | { kind: "inbox"; ws: string; task?: string | undefined }
  | { kind: "notification"; ws: string; id: string; generation: number }
  | { kind: "conversation"; ws: string; id: string }
  | { kind: "execution"; ws: string; id: string; generation: number };

export function taskHref(link: TaskLink) {
  const params = new URLSearchParams({ ws: link.ws });
  if ("id" in link) params.set("id", link.id);
  if ("generation" in link) params.set("generation", String(link.generation));
  if (link.kind === "inbox" && link.task) params.set("task", link.task);
  if (link.kind === "task" && link.run) params.set("run", link.run);
  return `#/${link.kind}?${params}`;
}

export function readTaskLink(hash: string): TaskLink | undefined {
  const [path, query] = hash.split("?", 2);
  const params = new URLSearchParams(query);
  const key = (name: string) => {
    const result = TriggerIdDto.safeParse(params.get(name));
    return result.success ? result.data : undefined;
  };
  const ws = key("ws"), id = key("id");
  if (!ws) return;
  if (path === "#/inbox") return { kind: "inbox", ws, task: key("task") };
  if (!id) return;
  if (path === "#/conversation") return { kind: "conversation", ws, id };
  const generation = Number(params.get("generation"));
  if (!Number.isSafeInteger(generation) || generation < 1) return;
  if (path === "#/task") return { kind: "task", ws, id, generation, run: key("run") };
  if (path === "#/notification") return { kind: "notification", ws, id, generation };
  if (path === "#/execution") return { kind: "execution", ws, id, generation };
}
