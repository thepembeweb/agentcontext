import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";

type Operation = "labChange" | "migrationDecision" | "migrationReview" | "migrationOutcome" | "groupUpdate" | "groupLibrary" | "authoring" | "publication" | "admission" | "templates" | "templateVersion" | "templateReview" | "trace" | "question" | "result" | "evaluation" | "approvalList" | "approvalDetail" | "resolution" | "comparison" | "sourceSearch" | "triggerList" | "scout" | "artifact" | "capture" | "export";
type Outcome = "success" | "network" | "denied";
type Gate = {
  notify: () => void;
  ready: Promise<void>;
  entered: boolean;
  completed: boolean;
  signal?: AbortSignal | undefined;
  release: (outcome: Outcome) => void;
  wait: Promise<Outcome>;
};
export function installProtectedReadBarriers() {
  const queue: Record<Operation, Gate[]> = { labChange: [], migrationDecision: [], migrationReview: [], migrationOutcome: [], groupUpdate: [], groupLibrary: [], authoring: [], publication: [], admission: [], templates: [], templateVersion: [], templateReview: [], trace: [], question: [], result: [], evaluation: [], approvalList: [], approvalDetail: [], resolution: [], comparison: [], sourceSearch: [], scout: [], artifact: [], capture: [], export: [], triggerList: [] };
  const gates = new Map<string, Gate>();
  const calls = { labChange: 0, migrationDecision: 0, migrationReview: 0, migrationOutcome: 0, groupUpdate: 0, groupLibrary: 0, authoring: 0, publication: 0, admission: 0, templates: 0, templateVersion: 0, templateReview: 0, trace: 0, question: 0, result: 0, evaluation: 0, approvalList: 0, approvalDetail: 0, resolution: 0, comparison: 0, sourceSearch: 0, scout: 0, artifact: 0, capture: 0, export: 0, triggerList: 0 };
  const prototype = AgentContextApiClient.prototype;
  const question = prototype.getRunQuestion,
    result = prototype.runResult;
  // Delay after the real validated response, including after its transport abort check.
  async function wait<T>(op: Operation, signal: AbortSignal | undefined, read: () => Promise<T>) {
    calls[op]++;
    const value = await read();
    const gate = !signal?.aborted && queue[op].shift();
    if (!gate) return value;
    gate.entered = true;
    gate.signal = signal;
    gate.notify();
    const outcome = await gate.wait;
    gate.completed = true;
    if (outcome === "denied")
      throw new AgentContextApiError({ code: "FORBIDDEN", message: "Access denied", requestId: "browser-test" });
    if (outcome === "network") throw new TypeError("Connection interrupted");
    return value;
  }
  const changeLab = prototype.changeScenarioLab;
  prototype.changeScenarioLab = function (...args) {return wait("labChange",undefined,()=>changeLab.apply(this,args));};
  const changeSkillAuthoring = prototype.changeSkillAuthoring;
  prototype.changeSkillAuthoring = function (...args) { return wait("authoring",args[3],()=>changeSkillAuthoring.apply(this,args)); };
  const { listAgentTemplates, getAgentTemplateVersion, validateAgentTemplate } = prototype;
  prototype.listAgentTemplates = function (...args) { return wait("templates",args[1],() => listAgentTemplates.apply(this,args)); };
  prototype.getAgentTemplateVersion = function (...args) { return wait("templateVersion",args[3],() => getAgentTemplateVersion.apply(this,args)); };
  prototype.validateAgentTemplate = function (...args) { return wait("templateReview",args[2],() => validateAgentTemplate.apply(this,args)); };
  const { publishAgentProfile, startAgentRun } = prototype;
  prototype.publishAgentProfile = function (...args) { return wait("publication",args[2],() => publishAgentProfile.apply(this,args)); };
  prototype.startAgentRun = function (...args) { return wait("admission",args[2],() => startAgentRun.apply(this,args)); };
  const decide = prototype.decideMigration, library = prototype.resourceLibrary;
  prototype.decideMigration = function (...args) { return wait("migrationDecision", args[3], () => decide.apply(this,args)); };
  prototype.resourceLibrary = function (...args) { return wait("groupLibrary", args[1], () => library.apply(this,args)); };
  const assess = prototype.assessMigration, outcome = prototype.inspectMigration, groupUpdate = prototype.changeResourceGroup;
  prototype.assessMigration = function (...args) { return wait("migrationReview", args[2], () => assess.apply(this,args)); };
  prototype.inspectMigration = function (...args) { return wait("migrationOutcome", args[2], () => outcome.apply(this,args)); };
  prototype.changeResourceGroup = function (...args) { return wait("groupUpdate", args[2], () => groupUpdate.apply(this,args)); };
  const version = prototype.readArtifactVersion;
  const download = prototype.exportArtifactVersion;
  prototype.exportArtifactVersion = function (...args) { return wait("export", args[4], () => download.apply(this,args)); };
  prototype.readArtifactVersion = function (...args) { return wait("artifact", args[3], () => version.apply(this,args)); };
  const capture = prototype.captureArtifact;
  prototype.captureArtifact = function (...args) { return wait("capture", args[2], () => capture.apply(this,args)); };
  const search = prototype.searchKnowledge;
  const inspectScout = prototype.inspectScout;
  prototype.inspectScout = function (...args) { return wait("scout",args[2],() => inspectScout.apply(this,args)); };
  const listTriggers = prototype.listTriggers;
  prototype.listTriggers = function (...args) {
    return wait("triggerList", args[1], () => listTriggers.apply(this, args));
  };
  prototype.searchKnowledge = function (...args) {
    return wait("sourceSearch", args[2], () => search.apply(this, args));
  };
  const compare = prototype.compareAgentEvaluations;
  prototype.compareAgentEvaluations = function (...args) {
    return wait("comparison", args[3], () => compare.apply(this,args));
  };
  const evaluation = prototype.getAgentEvaluation;
  prototype.getAgentEvaluation = function (...args) {
    return wait("evaluation", args[2], () => evaluation.apply(this, args));
  };
  const executionTrace = prototype.executionTrace;
  prototype.executionTrace = function (...args) {
    return wait("trace", args[3], () => executionTrace.apply(this, args));
  };
  prototype.getRunQuestion = function (...args) {
    return wait("question", args[2], () => question.apply(this, args));
  };
  prototype.runResult = function (...args) {
    return wait("result", args[3], () => result.apply(this, args));
  };
  const { listHumanApprovals, getHumanApproval, resolveHumanApproval } = prototype;
  prototype.listHumanApprovals = function (...args) {
    return wait("approvalList", args[1], () => listHumanApprovals.apply(this, args));
  };
  prototype.getHumanApproval = function (...args) {
    return wait("approvalDetail", args[2], () => getHumanApproval.apply(this, args));
  };
  prototype.resolveHumanApproval = function (...args) {
    return wait("resolution", args[3], () => resolveHumanApproval.apply(this, args));
  };
  return {
    // A stale discovery entry exercises the real exact-version 404 without adding a production V2.
    showUnavailableTemplateVersion(id: string, version: number) {
      const list = prototype.listAgentTemplates;
      prototype.listAgentTemplates = async function (...args) {
        const result = await list.apply(this,args), original = result.versions.find(v => v.id === id);
        return original ? { ...result, versions: [...result.versions, { ...original, version, configurable: false }] } : result;
      };
    },
    calls,
    arm(op: Operation, id: string) {
      let release!: (outcome: Outcome) => void;
      const wait = new Promise<Outcome>((r) => {
        release = r;
      });
      let notify!: () => void;
      const ready = new Promise<void>((r) => {
        notify = r;
      });
      const gate = { entered: false, completed: false, release, wait, ready, notify };
      gates.set(id, gate);
      queue[op].push(gate);
    },
    whenEntered(id: string) {
      return gates.get(id)!.ready;
    },
    state(id: string) {
      const g = gates.get(id)!;
      return { entered: g.entered, completed: g.completed, aborted: g.signal?.aborted ?? false };
    },
    release(id: string, outcome: Outcome) {
      gates.get(id)!.release(outcome);
    }
  };
}
declare global {
  interface Window {
    protectedReads: ReturnType<typeof installProtectedReadBarriers>;
  }
}
