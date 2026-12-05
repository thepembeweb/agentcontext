import { notifyManager, QueryCache } from "@tanstack/react-query";
import { protectedReadAgeMs } from "../src/current-connector-read";
import type { TaskOptions } from "../src/task-configuration";
import type { Task } from "../src/task-replacement";

type Refresh = "equivalent" | "revision" | "consent";
type Snapshot<T> = { value: T; deadline: number };
let cache: QueryCache | undefined;
let release: ((restore: boolean) => void) | undefined;
let applied = false;

const taskKey = ["conversation-task"];
const optionsKey = ["conversation-task-options"];

export function watchTaskReads() {
  if (cache) return Promise.resolve();
  return new Promise<void>(resolve => {
    const notify = QueryCache.prototype.notify;
    function capture(observedCache: QueryCache) {
      const task = observedCache.find({ queryKey: taskKey, exact: false });
      const options = observedCache.find({ queryKey: optionsKey, exact: false });
      if (task?.isActive() && options?.isActive() && task.state.status === "success" && options.state.status === "success") {
        cache = observedCache;
        QueryCache.prototype.notify = notify;
        resolve();
      }
    }

    QueryCache.prototype.notify = function (event) {
      notify.call(this, event);
      capture(this);
    };
  });
}

export function refreshBeforeClick(button: Element, refresh: Refresh) {
  if (release) throw new Error("Previous protected refresh still held.");
  applied = false;
  button.addEventListener("click", () => {
    const task = cache?.find<Snapshot<Task>>({ queryKey: taskKey, exact: false });
    const options = cache?.find<Snapshot<TaskOptions>>({ queryKey: optionsKey, exact: false });
    const previousTask = task?.state.data;
    const previousOptions = options?.state.data;
    if (!task || !options || !previousTask || !previousOptions) throw new Error("Protected queries unavailable in fixture.");

    // Cache writes happen inside the trusted click. The old form remains rendered until the test releases observer notifications.
    const notifications: (() => void)[] = [];
    notifyManager.setScheduler(callback => notifications.push(callback));
    const deadline = Math.max(performance.now() + protectedReadAgeMs, previousTask.deadline + 1, previousOptions.deadline + 1);
    const updatedTask = task.setData({ deadline, value: refresh === "revision"
      ? { ...previousTask.value, revision: previousTask.value.revision + 1 }
      : previousTask.value });
    const updatedOptions = options.setData({ deadline, value: refresh === "consent"
      ? { ...previousOptions.value, choices: [] }
      : previousOptions.value });
    applied = updatedTask !== previousTask && updatedOptions !== previousOptions;
    release = restore => {
      if (restore && task.state.data === updatedTask) task.setData(previousTask);
      if (restore && options.state.data === updatedOptions) options.setData(previousOptions);
      notifyManager.setScheduler(callback => { window.setTimeout(callback, 0); });
      for (const callback of notifications) callback();
    };
  }, { capture: true, once: true });
}

export function releaseTaskReads(restore = false) {
  release?.(restore);
  release = undefined;
  return applied;
}
