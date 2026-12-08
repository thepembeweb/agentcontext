import { projectQaCatalogue } from "./qa-catalogue";
import { QaFixtureStatus, QaGenerationPreparation, QaProfileId, ResourceGrantDto, UserDto, WorkspaceDto, WorkspaceMembershipDto } from "@agentcontext/contracts";
import { demoGrants, demoMemberships, demoScenarios, demoUsers, demoWorkspaces, qaFixturePlan, qaFixtureStatus,
  qaGrants, qaMemberships, qaOwner, qaProfile, qaUsers, qaWorkspaces } from "@agentcontext/demo-runtime";
import { SeededAgents } from "@agentcontext/adapters-mock";

function requireValid(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function unique(values: readonly string[], label: string) {
  requireValid(new Set(values).size === values.length, "Duplicate " + label);
}

export async function validateQaFixtures(root: string) {
  const catalogue = await projectQaCatalogue(root);
  const tests = new Set(catalogue.cases.map(entry => entry.id));
  const journeys = new Set(catalogue.journeys.map(entry => entry.id));
  const users = [qaOwner, ...demoUsers.slice(1), ...qaUsers].map(user => UserDto.parse(user));
  const workspaces = [...demoWorkspaces, ...qaWorkspaces].map(workspace => WorkspaceDto.parse(workspace));
  const memberships = [...demoMemberships, ...qaMemberships].map(membership => WorkspaceMembershipDto.parse(membership));
  const grants = [...demoGrants, ...qaGrants].map(grant => ResourceGrantDto.parse(grant));
  requireValid(catalogue.workspaces.length === workspaces.length && catalogue.workspaces.every(entry =>
    workspaces.some(workspace => workspace.id === entry.id && workspace.name === entry.name)), "QA workspace documentation differs from fixture seeds");
  unique(users.map(user => user.id), "fixture users");
  unique(users.map(user => user.email), "fixture emails");
  unique(workspaces.map(workspace => workspace.id), "fixture workspaces");
  unique(memberships.map(member => member.workspaceId + "/" + member.userId), "fixture memberships");
  unique(grants.map(grant => grant.id), "fixture grants");

  for (const workspace of workspaces) {
    requireValid(memberships.some(member => member.workspaceId === workspace.id && member.userId === workspace.createdBy &&
      member.role === "owner" && member.status === "active"), "Fixture workspace lacks its owner membership");
  }
  for (const membership of memberships) {
    requireValid(users.some(user => user.id === membership.userId) && workspaces.some(ws => ws.id === membership.workspaceId),
      "Unknown fixture membership reference");
  }
  for (const grant of grants) {
    requireValid(memberships.some(member => member.workspaceId === grant.workspaceId && member.userId === grant.subjectId) &&
      SeededAgents.some(agent => agent.id === grant.resourceId && agent.workspaceId === grant.workspaceId),
      "Unknown fixture grant reference");
  }

  const profiles = QaProfileId.options.map(qaProfile);
  unique(profiles.map(profile => profile.id), "QA profiles");
  const allPersonas = new Set<string>();
  const personaRefs = new Set<string>();
  for (const profile of profiles) {
    const scenario = demoScenarios.find(item => item.id === profile.baseScenarioId);
    requireValid(scenario && profile.modes.length && profile.modes.every(mode => scenario.modes.includes(mode)), "Incompatible base scenario");
    requireValid(profile.workspaces.every(id => workspaces.some(workspace => workspace.id === id)), "Unknown QA profile workspace");
    requireValid(profile.tests.every(id => tests.has(id)) && profile.journeys.every(id => journeys.has(id)), "Unknown QA catalogue reference");
    unique(profile.preparation, "QA profile preparation");
    requireValid(profile.features.length && profile.recipes.length && profile.limitations.length, "Missing QA preparation metadata");
    for (const mode of profile.modes) {
      const generation = qaFixturePlan(profile.id, profile.baseScenarioId, mode);
      QaGenerationPreparation.parse({ version: 1, applied: generation.preparation, skipped: generation.skipped });
      requireValid(generation.preparation.every(step =>
        (step !== "independent-github" && step !== "independent-aws") || generation.additionalWorkspaces.some(ws =>
          ws.id === "workspace-qa-repository" && ws.connectorAccessMode === "independent")), "Missing Independent connector workspace");
      requireValid(generation.preparation.every(step =>
        (step !== "retrieval-dataset" && step !== "knowledge-review") || scenario.seed === "knowledge"), "Missing reviewed knowledge prerequisite");
      requireValid(!generation.preparation.includes("repository-investigator") ||
        (mode === "simulated" && generation.preparation.includes("managed-github")), "Missing native Repository Investigator prerequisite");
      const expected = QaFixtureStatus.parse(qaFixtureStatus(profile.id, mode, profile.baseScenarioId));
      unique(expected.personas.flatMap(persona => [persona.id, ...persona.aliases]), "QA personas");
      requireValid(expected.personas.length === profile.personas.length &&
        expected.personas.every(persona => profile.personas.some(id => id === persona.id)), "Unknown QA profile persona");
      requireValid(expected.personas.every(persona => persona.memberships.every(member => profile.workspaces.includes(member.workspaceId))),
        "Persona membership is outside its profile");
      for (const persona of expected.personas) {
        allPersonas.add(persona.id);
        for (const id of [persona.id, ...persona.aliases]) personaRefs.add(id);
      }
      for (const variant of expected.variants) {
        requireValid(demoScenarios.some(row => row.id === variant.scenarioId && row.modes.length > 0), "Unknown QA profile variant");
      }
    }
  }
  for (const entry of [...catalogue.cases, ...catalogue.journeys]) {
    requireValid(entry.personaIds.every(id => personaRefs.has(id)), "Unknown persona reference in " + entry.id);
  }
  requireValid(allPersonas.size === users.length, "Some fixture users have no persona");
  return { profiles: profiles.map(profile => profile.id), personas: allPersonas.size, workspaces: workspaces.length,
    scenarios: demoScenarios.length, tests: tests.size, journeys: journeys.size };
}
