import { it } from "vitest";
import { InMemoryTaskNotifications, InMemoryTriggers } from "@agentcontext/adapters-mock";
import { notificationConformance, taskRepositoryConformance } from "./task-conformance";

it("retains immutable task and occurrence history with the matched intent and terminal state", async () => {
  const repo = new InMemoryTriggers(async (_event,apply) => apply());
  await taskRepositoryConformance(operation => operation(repo));
  const notifications = new InMemoryTaskNotifications(async (_event,apply) => apply());
  await notificationConformance(operation => operation(notifications));
  const failure = new InMemoryTaskNotifications(async (_event,apply) => apply());
  await notificationConformance(operation => operation(failure),"blocked");
});
