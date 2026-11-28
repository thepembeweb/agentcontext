import type { KnowledgeCitation } from "./knowledge-resources";

export type KnowledgeClaimAttribution = "published" | "source" | "interview" | "inferred" | "mixed";
export interface KnowledgeAssessment {
  status: "answered" | "partial" | "conflicting" | "clarification" | "insufficient";
  clarification: string | null;
  facets: { facet: string; state: "supported" | "missing" | "conflicting"; evidence: string[] }[];
  claims: { facet: string; text: string; attribution: KnowledgeClaimAttribution; evidence: string }[];
  evidenceGaps: string[];
}

type Kind = "processing" | "queue" | "rationale" | "retry" | "procedure" | "responsibility" | "components" | "architecture" | "fact";
interface Facet { kind: Kind; label: string; terms: string[] }
const stop = new Set("a an are as at and architecture approved asynchronous be behaviour between by can compare comparison components configuration configured conflicting decision describe design did do does documented documentation explain explanations evidence facts for from handles has how i in information involved is it its missing of on operational or order our procedure procedures processing rationale recommend responsibilities responsibility retry selected service services synchronous system team the their this to troubleshooting us use uses was what which why with work works would there runbook instead chosen choose chose selection queue flow configured can you tell me about refer clarify am referring behaviour".split(" "));
export const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
export const topics = (s: string) => [...new Set(words(s).filter(t => t.length > 1 && !stop.has(t)))];
const intersects = (a: readonly string[], b: readonly string[]) => a.some(t => b.includes(t));
const labels: Record<Kind, string> = {
  processing: "Processing service", queue: "Queue", rationale: "Decision rationale",
  retry: "Retry configuration", procedure: "Documented procedure", responsibility: "Responsibilities", components: "Components", architecture: "Architecture", fact: "Requested fact"
};

export function interpretKnowledge(question: string) {
  const q = question.toLowerCase();
  const subject = topics(q);
  const facets: Facet[] = [];
  const add = (kind: Kind) => facets.push({ kind, label: labels[kind], terms: subject });
  let clarification: string | null = null;
  if (/\bcompar(?:e|ing|ison)\b/u.test(q)) {
    const subjects = q.replace(/.*?(?:between |responsibilities of |roles of |compare )/u, "").replace(/^(?:the )?(?:documented )?(?:responsibilities|roles) of /u, "").split(/\s+(?:and|with|versus|vs\.?)\s+/u);
    for (const name of subjects.slice(0, 2)) {
      const terms = words(name).filter(t => t === "order" || !stop.has(t));
      if (terms.length) facets.push({ kind: "responsibility", label: "Responsibilities of " + terms.join(" ").slice(0, 180), terms });
    }
    if (facets.length !== 2 || facets[0]?.label === facets[1]?.label) clarification = "Which two named services should be compared?";
  } else {
    if (/which (?:\w+ )?service|who (?:handles|processes)|handled by/u.test(q)) add("processing");
    if (/\b(?:which|what) queue/u.test(q)) add("queue");
    if (/\bwhy\b|rationale|reason for|decision evidence|supports? (?:this|the) .*decision/u.test(q)) add("rationale");
    if (/\bretr(?:y|ies)\b/u.test(q)) add("retry");
    if (/runbook|procedur|steps|troubleshoot|operat(?:e|ional)/u.test(q)) add("procedure");
    if (/components|payment processing/u.test(q)) add("components");
    if (/architectur|how .*work|conflict|disagree/u.test(q) && !facets.some(f => f.kind === "rationale")) add("architecture");
  }
  if (!facets.length) add("fact");
  if (/\b(?:this|that|the unspecified) (?:architectural |design )?decision\b/u.test(q) && !/\b(?:for|about|to adopt|to use) [a-z]/u.test(q)) clarification = "Which decision and system should the evidence explain?";
  if (!subject.length && !/asynchronous|order.processing|approved operational|lambda|synchronous http/u.test(q)) {
    clarification ??= "Which system, procedure or decision should the published evidence describe?";
  }
  if (facets.length > 6) clarification = "Which six or fewer facts should the answer cover?";
  return { facets: [...new Map(facets.map(f => [f.label, f])).values()].slice(0, 6), clarification };
}
export interface ExcerptEvidence { id: string; citation: KnowledgeCitation }
const patterns: Record<Kind, RegExp> = {
  processing: /\b(?:handles?|processes|processed by|handled by|responsible for)\b/iu,
  queue: /\b(?:uses?|publishes? .*?to|enqueues? .*?(?:on|to)|queues? .*?(?:on|in))\b.*\b(?:sqs|queue|fifo|kafka)\b/iu,
  rationale: /\b(?:because|in order to|so that|motivated by|(?:chosen|selected|adopted|decided) .{0,70}\bto)\b/iu,
  retry: /\b(?:retr(?:y|ies|ied)|backoff|attempts?)\b.*(?:\d|once|twice|exponential|disabled|never)|\b(?:exponential|fixed|no) (?:backoff|retries)\b/iu,
  procedure: /\b(?:check|inspect|verify|compare|review|restart|isolate|correlate|drain|pause|record|escalate|monitor|confirm|rotate)\b/iu,
  responsibility: /\b(?:owns?|handles?|processes|manages?|validates?|authori[sz]es?|routes?|publishes?|consumes?|responsible for)\b/iu,
  components: /\b(?:uses?|includes?|calls?|connects?|invokes?|publishes?|consumes?|routes?|handles?|authori[sz]es?)\b/iu,
  architecture: /\b(?:uses?|publishes?|consumes?|routes?|sends?|processes|handles?|invokes?|calls?|feeds?|connects?|receives?)\b/iu,
  fact: /\b(?:is|are|has|uses?|owns?|handles?|requires?|supports?)\b/iu
};
// Only compare explicit values for the same functional relationship, never arbitrary different quotations.
function relation(text: string) {
  const s = text.toLowerCase().replace(/[.!?]$/u, "");
  const handler = /^(.+?) (?:handles|processes) (.+)$/u.exec(s);
  if (handler) return ["handler:" + handler[2], handler[1]!] as const;
  const queue = /^(.+?) uses (.+?) (?:as|for) (.+)$/u.exec(s);
  if (queue) return ["uses:" + queue[1] + ":" + queue[3], queue[2]!] as const;
  const retry = /^(.+?) retries (\d+) times/u.exec(s);
  if (retry) return ["retry:" + retry[1], retry[2]!] as const;
  return null;
}
export function assessKnowledge(question: string, evidence: readonly ExcerptEvidence[]): KnowledgeAssessment {
  const objective = interpretKnowledge(question);
  // Several reviewed sources may explicitly name distinct systems by the same local alias.
  const aliases = new Map<string, Set<string>>();
  for (const { citation } of evidence) {
    for (const match of citation.excerpt.matchAll(/(?:^|[.\n]\s*)([\w -]{2,64}?) (?:is also known as|is also called|has the alias) ([\w -]{2,48})[.!?\n]/giu)) {
      const alias = match[2]!.trim().toLowerCase();
      if (!words(alias).every(w => words(question).includes(w))) continue;
      const names = aliases.get(alias) ?? new Set<string>();
      names.add(match[1]!.trim().toLowerCase());
      aliases.set(alias, names);
    }
  }
  if ([...aliases.values()].some(names => names.size > 1)) objective.clarification = "Which named system do you mean? The published descriptions use the same alias.";
  const claims: KnowledgeAssessment["claims"] = [];
  const facets: KnowledgeAssessment["facets"] = [];
  for (const facet of objective.facets) {
    const values = new Map<string, Map<string, string>>();
    const refs = new Set<string>();
    const seen = new Set<string>();
    if (!objective.clarification) for (const { id, citation } of evidence) {
      for (const line of citation.excerpt.split(/\n+|(?<=[.!?])\s+/u)) {
        const text = line.trim();
        if (text.length > 1200 || seen.has(text) || text.startsWith("#") || !patterns[facet.kind].test(text) || claims.length >= 48) continue;
        // Omit the trailing fragment at the projection boundary; exact reads may supply the rest.
        if ((citation.excerpt.length === 1200 || citation.excerpt.length === 2400) &&
          citation.excerpt.endsWith(text) && !/[.!?]$/u.test(text)) continue;
        const context = words(text);
        const anchors = facet.terms;
        const matches = anchors.length ? anchors.every(term => context.includes(term)) :
          intersects(words(question).filter(t => ["order", "processing", "procedure", "operational", "asynchronous", "runbook"].includes(t)), context);
        if (!matches || (facet.kind === "processing" && /\border\b/iu.test(question) && !context.includes("order"))) continue;
        if (facet.kind === "rationale" && !/\b(?:chose|choose|chosen|selected|adopted|decision|instead|preferred|because)\b/iu.test(text)) continue;
        const attribution = citation.provenance.some(p => p.type === "inferred") ? "inferred" :
          /\binterview\b/iu.test(text) ? "interview" :
            citation.provenance.some(p => p.type === "interview") ? (citation.provenance.some(p => p.type === "source") ? "mixed" : "interview") :
              citation.provenance.some(p => p.type === "source") ? "source" : "published";
        claims.push({ facet: facet.label, text, attribution, evidence: id });
        seen.add(text);
        refs.add(id);
        const pair = relation(text);
        if (pair) {
          const alternatives = values.get(pair[0]) ?? new Map<string, string>();
          alternatives.set(pair[1], id);
          values.set(pair[0], alternatives);
        }
      }
    }
    const conflict = [...values.values()].some(group => group.size > 1 && new Set(group.values()).size > 1);
    facets.push({ facet: facet.label, state: conflict ? "conflicting" : refs.size ? "supported" : "missing", evidence: [...refs] });
  }
  const missing = facets.filter(f => f.state === "missing");
  const status: KnowledgeAssessment["status"] = objective.clarification ? "clarification" : facets.some(f => f.state === "conflicting") ? "conflicting" :
    !missing.length ? "answered" : missing.length === facets.length ? "insufficient" : "partial";
  return {
    status, facets, claims, clarification: objective.clarification,
    evidenceGaps: objective.clarification ? [objective.clarification] : !evidence.length ? ["No supporting evidence was available in the permitted scope."] :
      facets.flatMap(f => f.state === "missing" ? ["Missing direct published support for " + f.facet + "."] :
        f.state === "conflicting" ? ["Published sources disagree about " + f.facet + "."] : [])
  };
}
