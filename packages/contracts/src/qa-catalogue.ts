import type { QaFixtureContext } from "./scenario-lab";

type Context = QaFixtureContext;
export interface QaCatalogueEntry {
  id: string;
  title: string;
  source: string;
  runtime: string;
  modes: Context["mode"][];
  scenarios: Context["scenarioId"][];
  scenario: string;
  personas: string;
  personaIds: string[];
  status: string;
  limitations: string;
}

export interface QaCase extends QaCatalogueEntry {
  feature: string;
  priority: "P0" | "P1" | "P2";
  workspace: string;
  steps: { action: string; expected: string }[];
  sections: { title: string; markdown: string }[];
}

export interface QaJourney extends QaCatalogueEntry {
  objective: string;
  profiles: Context["profileId"][];
  participants: string;
  startingState: string;
  stages: { title: string; markdown: string }[];
  finalState: string;
  recovery: string;
  cleanup: string;
  evidence: string;
  cases: string[];
}

export interface QaCatalogue {
  digest: string;
  cases: QaCase[];
  journeys: QaJourney[];
  workspaces: { id: string; name: string }[];
}
