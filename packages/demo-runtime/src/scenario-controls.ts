import { FaultId, type FaultName, type LabChange, type LabSnapshot, type ControlVersion } from "@agentcontext/contracts";
import { PlatformConflictError, PlatformInvalidInputError } from "@agentcontext/application";
import type { Clock, LambdaDataProvider, ModelScheduler } from "@agentcontext/ports";
import { scenarioManifest } from "./scenario-manifests";

export class ScenarioControls {
  private rules = new Map<FaultName, number | null>();
  private activity: LabSnapshot["activity"] = [];
  private revision = 0;
  private skipFirstIndex = false;
  get controlRevision() { return this.revision; }
  readonly supportedFaults;
  constructor(readonly scenario: LabSnapshot["current"], readonly generation: number, readonly clock: Clock,
    readonly mode: LabSnapshot["mode"], private readonly current: () => boolean) {
    this.supportedFaults = FaultId.options.filter(id => id.startsWith("jira-") ? scenario === "jira-follow-up" && mode === "simulated"
      : !(mode === "mock" && ["aws-unavailable","metrics-unavailable","metrics-incomplete","metrics-latency"].includes(id)));
  }
  defaults() {
    this.skipFirstIndex = this.scenario === "indexing-failure";
    this.rules = new Map(scenarioManifest(this.scenario).defaultFaults.filter(r => this.supportedFaults.includes(r.id)).map(r => [r.id, r.remaining]));
  }
  check(pin: ControlVersion) {
    if (!this.current() || pin.expectedGeneration !== this.generation || pin.expectedRevision !== this.revision)
      throw new PlatformConflictError("Scenario controls changed. Refresh the current state.");
  }
  record(operation: string) {
    this.activity.unshift({operation, revision: ++this.revision, timestamp: this.clock.now().toISOString()});
    this.activity.length = Math.min(this.activity.length,24);
  }
  change(input: Exclude<LabChange,{operation:"advance"|"advance-next"}>) {
    switch (input.operation) {
      case "activate":
        if (!this.supportedFaults.includes(input.rule.id)) throw new PlatformInvalidInputError("Unsupported fault in this environment");
        if (input.rule.id === "indexing-failure") this.skipFirstIndex = false;
        this.rules.set(input.rule.id,input.rule.remaining); break;
      case "clear": this.rules.delete(input.id); break;
      case "clear-all": this.rules.clear(); break;
      case "defaults": this.defaults(); break;
    }
    this.record(input.operation + (input.operation === "activate" ? " " + input.rule.id : input.operation === "clear" ? " " + input.id : ""));
  }
  consume(id: FaultName) {
    if (!this.current()) throw new PlatformConflictError("Retired simulation");
    const remaining = this.rules.get(id);
    if (remaining === undefined) return false;
    if (id === "indexing-failure" && this.skipFirstIndex) { this.skipFirstIndex = false; return false; }
    if (remaining === 1) this.rules.delete(id);
    else if (remaining !== null) this.rules.set(id,remaining - 1);
    this.record("consumed " + id);
    return true;
  }
  snapshot() {
    return {generation:this.generation, revision:this.revision, now:this.clock.now().toISOString(), mode:this.mode,
      canManage:true as const, supportedFaults:[...this.supportedFaults], activeFaults:Array.from(this.rules,([id,remaining])=>({id,remaining})),
      activity:structuredClone(this.activity)};
  }
  lambda(data: LambdaDataProvider, scheduler: ModelScheduler): LambdaDataProvider {
    const check = () => { if (this.consume("aws-unavailable")) throw new Error("Synthetic AWS unavailable"); };
    return {
      configuration: context => { check(); return data.configuration(context); },
      logs: (context,query) => { check(); return data.logs(context,query); },
      metrics: async (context,query) => {
        check();
        if (this.consume("metrics-unavailable")) throw new Error("Synthetic metrics unavailable");
        if (this.consume("metrics-latency")) {
          const signal = context.signal;
          signal.throwIfAborted();
          await new Promise<void>((resolve,reject) => {
            const cancel = scheduler.schedule(Math.min(100,context.timeoutMs),() => {
              signal.removeEventListener("abort",abort);
              if (context.timeoutMs <= 100) reject(new Error("Synthetic metrics deadline elapsed"));
              else resolve();
            });
            function abort() { cancel(); reject(new Error("Synthetic metrics request cancelled")); }
            signal.addEventListener("abort",abort,{once:true});
          });
          if (!this.current()) throw new PlatformConflictError("Retired metrics read");
        }
        if (this.consume("metrics-incomplete")) {
          const start = Date.parse(query.window.start), minutes = (Date.parse(query.window.end)-start)/60000;
          const datapoints = Array.from({length: minutes*60/query.periodSeconds}, (_, i) => ({
            start:new Date(start+i*query.periodSeconds*1000).toISOString(),value:null,observedMinutes:0
          }));
          return {datapoints,summary:{expectedMinutes:minutes,observedMinutes:0,value:null,complete:false,invocations:0,errors:0,errorRate:null}};
        }
        return data.metrics(context,query);
      }
    };
  }
}
