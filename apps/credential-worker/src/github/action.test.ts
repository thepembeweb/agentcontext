import { expect, it, vi } from "vitest";
import { githubOperationBudget, withGitHubReader } from "./action";

const start = 1_000;
const clock = { now: () => new Date(start) };

it("bounds an authority or reader promise that ignores cancellation",async () => {
  const controller = new AbortController();
  const budget = githubOperationBudget(clock,{ deadline: start+30_000,cancellation: controller.signal });
  let fail!: (error: Error) => void;
  const pending = budget.run(() => new Promise((_resolve,reject) => { fail = reject; }));
  const failed = expect(pending).rejects.toMatchObject({ code: "cancelled" });
  controller.abort(new Error("protected caller diagnostic"));
  await failed;
  fail(Error("protected late provider diagnostic"));
  await new Promise(resolve => setImmediate(resolve));
  const unused = vi.fn();
  await expect(budget.run(unused)).rejects.toMatchObject({ code: "cancelled" });
  expect(unused).not.toHaveBeenCalled();
});

it("closes a reader created after the operation budget has expired",async () => {
  const budget = githubOperationBudget(clock,{ deadline: start+20 });
  const reader = { close: vi.fn(),readExact: vi.fn() };
  let open!: (value: typeof reader) => void;
  const use = vi.fn();
  const pending = withGitHubReader(() => new Promise(resolve => { open = resolve; }),budget,use);
  await expect(pending).rejects.toMatchObject({ code: "timeout" });
  expect(use).not.toHaveBeenCalled();
  open(reader);
  await new Promise(resolve => setImmediate(resolve));
  expect(reader.close).toHaveBeenCalledOnce();
});

it("cannot extend a caller deadline by starting another stage",async () => {
  let time = start;
  const budget = githubOperationBudget({ now: () => new Date(time) },{ deadline: start+50 });
  await budget.run(async () => { time += 49; });
  await expect(budget.run(async () => { time += 1; })).rejects.toMatchObject({ code: "timeout" });
});
