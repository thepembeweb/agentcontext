import type { KnowledgeCitation } from "./knowledge-resources";

import { assertionBody, explicitRelation, knowledgeContextTags, indirectAssertion, inferenceFrame, interviewFrame, negation, qualification, type Relation } from "./knowledge-assertions";

export type KnowledgeClaimAttribution = "published" | "source" | "interview" | "inferred" | "mixed";
export interface KnowledgeAssessment {
  status: "answered" | "partial" | "conflicting" | "clarification" | "insufficient";
  clarification: string | null;
  facets: { facet: string; state: "supported" | "missing" | "conflicting"; evidence: string[] }[];
  claims: { facet: string; text: string; attribution: KnowledgeClaimAttribution; evidence: string }[];
  evidenceGaps: string[];
}

type Kind = "processing" | "ownership" | "queue" | "rationale" | "retry" | "visibility" | "timeout" | "procedure" | "responsibility" | "components" | "architecture" | "fact";
export interface KnowledgeFacet { kind: Kind; label: string; terms: string[]; clause: string; negative: boolean }
const stop = new Set(("a an are as at and architecture architectural approved asynchronous be behaviour behavior between by can compare comparison components configuration configured conflicting decision describe design did do does documented documentation explain explanations evidence facts for from handles handle handled has how i in information involved is it its missing of on operational or order our procedure procedures processing rationale recommend responsibilities responsibility retry retries selected service services synchronous system team the their this to troubleshooting us use uses was what which why with work works would there runbook instead chosen choose chose selection queue flow configured can you tell me about refer clarify am referring behaviour " +
  "not never doesn't don't who owns own owned owner ownership processes process manages set setting visibility timeout execution duration attempts count times many number maximum max attempt details much long any how often does used were are confirm confirmed specifically both properties difference disagree disagreements conflict backoff confirmed independently verified inferred inference attributed configuration technology").split(" "));
export const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
export const topics = (s: string) => [...new Set(words(s.replace(/n['’]t\b/giu, " not")).filter(t => t.length > 1 && !stop.has(t)))];
const labels: Record<Kind, string> = {
  processing: "Processing service", ownership: "Service owner", queue: "Queue", rationale: "Decision rationale",
  retry: "Retry configuration", visibility: "Queue visibility timeout", timeout: "Execution timeout", procedure: "Documented procedure",
  responsibility: "Responsibilities", components: "Components", architecture: "Architecture", fact: "Requested fact"
};
function kinds(clause: string): Kind[] {
  const found: Kind[] = [];
  if (/\b(?:who|service|does|do|worker)\b.*\b(?:handle[sd]?|process(?:es)?)\b|\b(?:handled|processed) by\b/u.test(clause)) found.push("processing");
  if (/\b(?:owns?|owner|ownership|owned by)\b/u.test(clause)) found.push("ownership");
  if (/\bvisibility[\s-]+timeout/u.test(clause)) found.push("visibility");
  if (/\b(?:(?:execution|lambda|function) timeout|timeout)\b/u.test(clause.replace(/visibility[\s-]+timeout/gu, ""))) found.push("timeout");
  if (/\b(?:which|what) (?:queue|technology)|\b(?:use|uses|using) (?:sqs|kafka|rabbitmq)\b/u.test(clause) && !found.includes("visibility")) found.push("queue");
  if (/\bwhy\b|rationale|reason for|decision evidence|supports? (?:this|the) .*decision/u.test(clause)) found.push("rationale");
  if (/\bretr(?:y|ies)\b|\b(?:attempts|backoff)\b/u.test(clause)) found.push("retry");
  if (/runbook|procedur|steps|troubleshoot|operat(?:e|ional)/u.test(clause)) found.push("procedure");
  if (/components|payment processing/u.test(clause) && !found.includes("processing")) found.push("components");
  if (!found.length && /architectur|how .*work|conflict|disagree/u.test(clause)) found.push("architecture");
  return found;
}
export function interpretKnowledge(question: string) {
  const q = question.toLowerCase();
  const facets: KnowledgeFacet[] = [];
  let clarification: string | null = null;
  if (/\bcompar(?:e|ing|ison)\b/u.test(q)) {
    const subjects = q.replace(/.*?(?:between |responsibilities of |roles of |compare )/u, "").replace(/^(?:the )?(?:documented )?(?:responsibilities|roles) of /u, "").split(/\s+(?:and|with|versus|vs\.?)\s+/u);
    for (const name of subjects.slice(0, 2)) {
      const terms = words(name).filter(t => t === "order" || !stop.has(t));
      if (terms.length) facets.push({ kind: "responsibility", label: "Responsibilities of " + terms.join(" ").slice(0, 180), terms, clause: name, negative: false });
    }
    if (facets.length !== 2 || facets[0]?.label === facets[1]?.label) clarification = "Which two named services should be compared?";
  } else {
    // Keep new requested properties separate; a pronoun or omitted subject inherits the preceding subject.
    const clauses = q.replace(/[?!.]+$/u, "").split(/\s*(?:[;?]\s*|(?:,\s*(?:and\s+)?|\s+and\s+)(?=(?:how|why|what|which|who|does|is|its|their|retr(?:y|ies)|(?:execution|visibility) timeout)\b))\s*/u).filter(Boolean);
    let subject: string[] = [];
    for (const clause of clauses) {
      const requested = kinds(clause);
      const terms = topics(clause);
      const implicitSubject = /\b(?:it|its|their)\b|^(?:how|what)\b.*\b(?:after|during|upon)\b/u.test(clause);
      const local = implicitSubject ? [...new Set([...subject, ...terms])] : terms.length ? terms : subject;
      for (const kind of requested.length ? requested : ["fact" as const]) {
        facets.push({ kind, label: labels[kind], terms: local, clause, negative: negation.test(clause) });
      }
      if (terms.length) subject = terms;
    }
  }
  if (!facets.length) facets.push({ kind: "fact", label: labels.fact, terms: [], clause: q, negative: false });
  if (/\b(?:this|that|the unspecified) (?:architectural |design )?decision\b/u.test(q) && !/\b(?:for|about|to adopt|to use) [a-z]/u.test(q)) clarification = "Which decision and system should the evidence explain?";
  if (!topics(q).length && !/asynchronous|order.processing|approved operational|lambda|synchronous http|timeout|retry|queue/u.test(q)) {
    clarification ??= "Which system, procedure or decision should the published evidence describe?";
  }
  if (facets.length > 6) clarification = "Which six or fewer facts should the answer cover?";
  for (const facet of facets.filter(f => facets.filter(other => other.kind === f.kind).length > 1 && f.kind !== "responsibility")) {
    facet.label = (facet.label + " (" + facet.clause + ")").slice(0,240);
  }
  return { facets: [...new Map(facets.map(f => [f.label,f])).values()].slice(0,6), clarification };
}
export interface ExcerptEvidence { id: string; citation: KnowledgeCitation }
// Test named entities in their relationship roles for directed questions.
function supports(facet: KnowledgeFacet, text: string, relation: Relation | null) {
  const body = assertionBody(text);
  const tokens = words(body);
  const scope = relation?.context.split("|") ?? [];
  if (!facet.terms.every(t => tokens.includes(t) || scope.includes(t))) return false;
  const context = knowledgeContextTags(facet.clause);
  if (relation && !context.every(t => relation.context.split("|").includes(t))) return false;
  if (indirectAssertion(text) || (!relation?.negative && negation.test(body))) return false;
  switch (facet.kind) {
    case "processing":
    case "ownership": {
      if (!relation || relation.property !== (facet.kind === "processing" ? "handler" : "owner")) return false;
      const specific = /\b(?:does|do) (.+?) (?:not )?(?:handle|process|own) (.+)/u.exec(facet.clause);
      const task = specific?.[2] ?? facet.clause.replace(/.*?\b(?:handles?|process(?:es)?|owns?)\s+/u, "");
      const taskWords = (s: string) => words(s).filter(t => t === "order" || t === "processing" || !stop.has(t));
      const required = taskWords(task).filter(t => !context.includes(t));
      return required.length > 0 && required.join(" ") === taskWords(relation.subject).join(" ") &&
        (!specific || topics(specific[1]!).join(" ") === topics(relation.value).join(" ") || !topics(specific[1]!).length);
    }
    case "visibility": return relation?.property === "visibility-timeout";
    case "timeout": return relation?.property === "execution-timeout" || (relation?.property === "timeout" && !/\b(?:execution|function) timeout\b/u.test(facet.clause));
    case "retry": {
      if (/\bbackoff\b/u.test(body)) return !/\b(?:many|count|attempts|times)\b/u.test(facet.clause) &&
        /^.+? (?:uses|has) (?:fixed|exponential) (?:retry )?backoff$/u.test(body);
      return !/\bbackoff\b/u.test(facet.clause) && (relation?.property === "retry-count" || relation?.property === "attempt-limit");
    }
    case "queue": {
      if (!relation || (relation.property !== "queue" && !(relation.property === "technology" && /technology/u.test(facet.clause)))) return false;
      const directed = /\bdoes (.+?) (?:not )?use (.+)/u.exec(facet.clause);
      return directed ? topics(directed[1]!).every(t => words(relation.subject).includes(t)) &&
        topics(directed[2]!).every(t => words(relation.value).includes(t)) : facet.terms.every(t => words(relation.subject).includes(t));
    }
    case "rationale": {
      // Subject and selection must occur on the decision side of the causal connective.
      const decision = /^(.+?\b(?:chose|chosen|selected|adopted|preferred)\b.*?)\s+(?:because|so that|in order to|to)\s+(.+)$/u.exec(body);
      if (!decision) return false;
      const [selected, alternative] = decision[1]!.split(/\binstead of\b/u);
      const [asked, compared] = facet.clause.split(/\binstead of\b/u);
      const decisionSide = (selected ?? "") + " " + (alternative?.split(/\bfor\b/u)[1] ?? "");
      const requested = compared ? topics(asked!) : facet.terms;
      return requested.every(t => words(decisionSide).includes(t)) &&
        (!compared || (!!alternative && topics(compared).every(t => words(alternative).includes(t))));
    }
    case "procedure": return /^(?:for [\w -]+,\s*)?(?:check|inspect|verify|compare|review|restart|isolate|correlate|drain|pause|record|escalate|monitor|confirm|rotate)\b/u.test(body);
    case "responsibility": {
      const action = /^(.+?) (?:owns|handles|processes|manages|validates|authori[sz]es|routes|publishes|consumes) (.+)$/u.exec(body);
      return !!action && facet.terms.every(t => words(action[1]!).includes(t));
    }
    case "components":
    case "architecture":
      if (!facet.terms.length && !words(facet.clause).some(t => ["order","processing","asynchronous"].includes(t) && tokens.includes(t))) return false;
      return !!relation || /^[\w -]+ (?:publishes|consumes|invokes|calls|routes|authori[sz]es|receives|sends) [\w -]+$/u.test(body);
    case "fact": return false;
  }
}
interface Statement {
  id: string;
  text: string;
  origin: string;
  attribution: KnowledgeClaimAttribution;
  relation: Relation | null;
}

function statements(evidence: readonly ExcerptEvidence[]): Statement[] {
  const result: Statement[] = [];
  for (const { id, citation } of evidence) {
    if (citation.headingPath.some(h => qualification(h) || negation.test(h))) continue;
    for (const paragraph of citation.excerpt.split(/\n+/u)) {
      // A scenario introduction can govern several sentences in this paragraph.
      if (/^(?:[-*]\s*)?(?:hypothetical(?: example| scenario)?|for example|example|suppose|imagine|what if)\b/iu.test(paragraph.trim())) continue;
      for (const sentence of paragraph.split(/(?<=[.!?])\s+/u)) {
        const text = sentence.trim();
        if (!text || text.length > 1200 || text.startsWith("#") || qualification(text)) continue;
        if ((citation.excerpt.length === 1200 || citation.excerpt.length === 2400) &&
          citation.excerpt.endsWith(text) && !/[.!?]$/u.test(text)) continue;
        const sourceText = text.replace(/^[*-]\s+/u, "");
        const attribution = inferenceFrame.test(sourceText) || citation.provenance.some(p => p.type === "inferred") ? "inferred" :
          interviewFrame.test(sourceText) ? "interview" :
            citation.provenance.some(p => p.type === "interview") ? (citation.provenance.some(p => p.type === "source") ? "mixed" : "interview") :
              citation.provenance.some(p => p.type === "source") ? "source" : "published";
        const origin = JSON.stringify([citation.workspaceId, citation.documentId, citation.revisionId, citation.chunkId, text]);
        result.push({ id, text, origin, attribution, relation: explicitRelation(text, citation.headingPath, citation.documentId) });
      }
    }
  }
  return result;
}

function assessFacet(facet: KnowledgeFacet, candidates: readonly Statement[]) {
  const claims = new Map<string, Statement>();
  const groups = new Map<string, { positive: Set<string>; negative: Set<string> }>();
  const inferenceRequested = /\b(?:inferred|inference)\b/u.test(facet.clause);
  const matching = candidates.filter(s => {
    if ((s.attribution === "inferred") !== inferenceRequested) return false;
    if (s.attribution === "mixed" && !/\battributed\b/u.test(facet.clause)) return false;
    if (s.attribution === "interview" && /\b(?:verified|confirmed|independently)\b/u.test(facet.clause)) return false;
    return supports(facet, s.text, s.relation);
  });
  for (const s of matching) {
    const r = s.relation;
    if (!!r?.negative === facet.negative && !claims.has(s.origin)) claims.set(s.origin, s);
    if (!r) continue;
    const key = JSON.stringify([r.subject, r.property, r.context]);
    const group = groups.get(key) ?? { positive: new Set<string>(), negative: new Set<string>() };
    (r.negative ? group.negative : group.positive).add(r.value);
    groups.set(key, group);
  }
  let conflict = false;
  for (const s of matching) {
    const r = s.relation;
    if (!r) continue;
    const group = groups.get(JSON.stringify([r.subject, r.property, r.context]))!;
    // Two distinct denials can both be true. A denial contradicts only the corresponding assertion.
    if ((!facet.negative && !r.negative && group.positive.size > 1) || (group.positive.has(r.value) && group.negative.has(r.value))) {
      conflict = true;
      if (!claims.has(s.origin)) claims.set(s.origin, s);
    }
  }
  const state: KnowledgeAssessment["facets"][number]["state"] = conflict ? "conflicting" : claims.size ? "supported" : "missing";
  const evidence = [...new Set([...claims.values()].map(s => s.id))];
  return { facet: { facet: facet.label, state, evidence },
    claims: [...claims.values()].map(s => ({ facet: facet.label, evidence: s.id, text: s.text, attribution: s.attribution })) };
}

export function assessKnowledge(question: string, evidence: readonly ExcerptEvidence[]): KnowledgeAssessment {
  const objective = interpretKnowledge(question);
  const candidates = statements(evidence);
  const aliases = new Map<string, Set<string>>();
  for (const { text, attribution } of candidates) {
    if (attribution === "inferred" || attribution === "mixed") continue;
    const match = /^([\w -]{2,64}?) (?:is also known as|is also called|has the alias) ([\w -]{2,48})$/u.exec(assertionBody(text));
    if (!match || negation.test(text) || !words(match[2]!).every(w => words(question).includes(w))) continue;
    const names = aliases.get(match[2]!) ?? new Set<string>();
    names.add(match[1]!);
    aliases.set(match[2]!, names);
  }
  if ([...aliases.values()].some(names => names.size > 1)) objective.clarification = "Which named system do you mean? The published descriptions use the same alias.";
  const assessed = objective.facets.map(f => assessFacet(f, objective.clarification ? [] : candidates));
  const claims = assessed.flatMap(a => a.claims);
  const facets = assessed.map(a => a.facet);
  if (claims.length > 48) return { status: "clarification", clarification: "Narrow the question to fewer published statements.",
    facets: objective.facets.map(f => ({ facet: f.label, state: "missing", evidence: [] })), claims: [], evidenceGaps: ["The answer would exceed the claim limit."] };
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
