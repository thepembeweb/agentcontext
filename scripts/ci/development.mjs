import { emitPlan, event, planGit } from "./impact.mjs";

const pull = event().pull_request;
emitPlan(planGit({ base: pull.base.sha, candidate: pull.head.sha }));
