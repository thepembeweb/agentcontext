import type { IngestionOutput } from "@agentcontext/domain";

export interface RefineryPrompt {
  text: string;
  rationale: string;
  mode: "scripted" | "manual";
}

function candidates(output: IngestionOutput): RefineryPrompt[] {
  return [
    ...output.contradictions.map((item): RefineryPrompt => ({
      text: `How should the conflicting source material be understood? ${item.description}`,
      rationale: "Conflicting source evidence requires human review.",
      mode: "manual"
    })),
    ...output.questions.map((text, index): RefineryPrompt => ({
      text, rationale: output.gaps[index] ?? "The source material needs further context.", mode: "scripted"
    }))
  ];
}

export function questionEvidenceTarget(output: IngestionOutput, text: string): { target: "gap" | "contradiction"; index: number } | null {
  const contradiction = output.contradictions.findIndex((item) =>
    text === `How should the conflicting source material be understood? ${item.description}`);
  if (contradiction >= 0) return { target: "contradiction", index: contradiction };
  const gap = output.questions.indexOf(text);
  return gap >= 0 && gap < output.gaps.length ? { target: "gap", index: gap } : null;
}

export function initialRefineryPrompt(output: IngestionOutput, objective?: string): RefineryPrompt {
  return candidates(output)[0] ?? {
    text: objective ? `What important context is missing for ${objective}?` : "What important context is missing from this source material?",
    rationale: "No supported scripted gap was detected; provide context manually.",
    mode: "manual"
  };
}

export function nextRefineryPrompt(previous: RefineryPrompt, answer: string, output?: IngestionOutput,
  asked: readonly string[] = []): RefineryPrompt | null {
  if (previous.mode === "manual") return output ? candidates(output).find((item) => !asked.includes(item.text)) ?? null : null;
  if (/\b(decoupl\w*|scal\w*)\b/i.test(answer)) {
    return {
      text: "What happens when downstream processing fails or the same event is delivered twice?",
      rationale: "The answer describes decoupling or scaling but does not explain failure handling.",
      mode: "manual"
    };
  }
  return {
    text: "Please clarify the rationale or provide additional context manually.",
    rationale: "The scripted adapter could not determine a supported follow-up from this answer.",
    mode: "manual"
  };
}
