/** A deliberately small grammar for comparable, explicitly stated organisational facts. */
export type Property = "handler" | "owner" | "queue" | "technology" | "retry-count" | "attempt-limit" | "visibility-timeout" | "execution-timeout" | "timeout";
export interface Relation {
  subject: string;
  property: Property;
  value: string;
  context: string;
  negative: boolean;
}
const normalize = (s: string) => s.toLowerCase().replace(/[’']/gu, "'").replace(/\s+/gu, " ").trim();
const entity = (s: string) => normalize(s).replace(/^(?:the|a|an) /u, "").replace(/'s$/u, "").trim();
const environment = /\b(prod(?:uction)?|dev(?:elopment)?|staging|test)\b/giu;
const temporal = /\b(previous(?:ly)?|former(?:ly)?|historical(?:ly)?|old|current(?:ly)?|now|today|as of \d{4}(?:-\d{2}-\d{2})?|v\d+)\b/giu;
function contextTags(s: string) {
  const tags = [];
  for (const [word] of s.matchAll(environment)) {
    tags.push(word.startsWith("prod") ? "production" : word.startsWith("dev") ? "development" : word);
  }
  for (const [word] of s.matchAll(temporal)) {
    tags.push(/^(?:previous|former|historical|old)/u.test(word) ? "previous" : /^(?:current|now|today)/u.test(word) ? "current" : word);
  }
  for (const [scope] of s.matchAll(/\b(?:batch|interactive|failover|primary|replica|canary|backup|nightly|peak|off-peak)\b/gu)) tags.push(scope);
  for (const [scope] of s.matchAll(/\b(?:us|eu|ap|sa|ca|af|me)-(?:[a-z]+-)+\d+\b|\b(?:before|after|during|since) (?:the )?[\w-]+(?: [\w-]+)?/gu)) tags.push(scope);
  return [...new Set(tags)].sort();
}
export function knowledgeContextTags(text: string) { return contextTags(normalize(text)); }

const numerals: Record<string, number> = { zero: 0, one: 1, once: 1, two: 2, twice: 2, three: 3, four: 4, five: 5, six: 6, ten: 10, sixty: 60 };
function quantity(word: string, unit?: string) {
  const n = /^\d+(?:\.\d+)?$/u.test(word) ? Number(word) : numerals[word];
  const scale = !unit || /^(?:ms|milliseconds?)$/u.test(unit) ? 1 : /^(?:s|sec(?:ond)?s?)$/u.test(unit) ? 1000 : 60_000;
  if (n === undefined || !Number.isSafeInteger(n * scale)) return null;
  return String(n * scale);
}

export type Qualification = "question" | "conditional" | "hypothetical" | "unknown" | "uncertain";
export function qualification(text: string): Qualification | undefined {
  if (/\?|\b(?:whether|open question)\b/iu.test(text)) return "question";
  if (/\b(?:if|unless|when|whenever|provided that|as long as|in the event|depending on|subject to|only during|in case)\b/iu.test(text)) return "conditional";
  if (/\b(?:examples?|hypothetical(?:ly)?|suppose|imagine|illustrat(?:ive|ion)|would|proposed|proposal|planned|planning|counterfactual|theoretical|pretend|fictional|speculative|might one day)\b/iu.test(text)) return "hypothetical";
  if (/\b(?:unknown|unclear|undocumented|unspecified|unconfirmed|unverified|unavailable|undecided|undetermined|missing|tbd|to be determined|no evidence|not (?:yet )?(?:known|specified|documented|confirmed|clear|established|verified)|cannot (?:confirm|determine))\b/iu.test(text)) return "unknown";
  if (/\b(?:may|might|could|possibly|perhaps|probably|potentially|likely|unlikely|possible|plausible|tentative|uncertain|unproven|alleged|appears?|seems?|believe[ds]?|suspect(?:ed|s)?|allegedly|reportedly|rumou?red|assum(?:e[ds]?|ption)|suggests?|estimated|should be|expected to)\b|\bcan (?:handle|process|own|use|retry)\b/iu.test(text)) return "uncertain";
  return undefined;
}
export const negation = /\b(?:not|never|no|neither|cannot|without|instead of handling|no longer)\b|\b\w+n['’]t\b/iu;
const unsupportedClause = /[;"“”]|\b(?:although|but|whereas|while|which|who|that (?:handles|processes)|said|reports? that|says|claims? that|thinks?|denies?|disputes?|asked|mentions?|ignores?|implies?|fails? to|false that|incorrect that|failed to|not always|false|incorrect|erroneous|allegation|disproved|rejected the idea)\b/u;

export function indirectAssertion(text: string) { return unsupportedClause.test(assertionBody(text)); }

export const interviewFrame = /^(?:(?:in|according to) (?:the |an? )?(?:developer )?interview|the interviewee (?:says|reports)),?\s+/iu;
export const inferenceFrame = /^(?:we infer that|our inference is that|inferred claim:)\s+/iu;
export function assertionBody(text: string) {
  return normalize(text).replace(/^[*-]\s+/u, "").replace(interviewFrame, "").replace(inferenceFrame, "")
    .replace(/\s*\[evidence:.*$/u, "").replace(/[.!]$/u, "");
}

export function explicitRelation(text: string, headings: readonly string[], documentId: string): Relation | null {
  const body = assertionBody(text);
  if (unsupportedClause.test(body) || /\b(?:or|and)\b/u.test(body)) return null;
  const tags = contextTags([body, ...headings].join(" ").toLowerCase());
  // A section can qualify use even when its heading is outside the known scope vocabulary.
  const context = [...tags, ...headings.map(h => "section:" + normalize(h))].join("|");
  // Extract only familiar contextual modifiers. Other material stays in the subject or prevents a match.
  const s = body.replace(/^(?:in|for) (?:the )?(?:production|development|staging|test|prod|dev)(?: environment)?,?\s+/u, "")
    .replace(/\s+in (?:the )?(?:production|development|staging|test|prod|dev)(?: environment)?$/u, "")
    .replace(environment, "").replace(temporal, "").replace(/\s+/gu, " ").replace(/^\s*,?\s*|\s+$/gu, "");
  function fact(subject: string, property: Property, value: string, negative = false): Relation | null {
    if (!subject || !value || subject.length > 160 || value.length > 160 ||
      /\b(?:that|because|implies|infers?|inferred|is|are|was|were|suggests|why|denied)\b|[,;?]/u.test(subject + " " + value)) return null;
    return { subject: entity(subject), property, value: entity(value), context, negative };
  }
  // Rewrite only explicit property syntax. Keep unrecognised scope attached to its subject.
  const configuration = s.replace(/^(.+?) has (?:a|an) ((?:queue )?visibility timeout|(?:execution|function|lambda) timeout) of /u, "$1 $2 is ")
    .replace(/^(.+?) times out after /u, "$1 execution timeout is ");
  const config = /^(.*?)\s*\b(visibility timeout|execution timeout|lambda timeout|function timeout|timeout)(?: (?:for|of|on) (.+?))?\s*(?::\s*| (?:is(?: set to| configured (?:at|to))?|was(?: set to)?|equals|defaults to|=) )(not )?(\d+(?:\.\d+)?|[a-z]+)\s*(ms|milliseconds?|s|secs?|seconds?|mins?|minutes?)$/u.exec(configuration);
  if (config) {
    const named = entity(config[3] ?? config[1]!).replace(/^(?:the|its)$/u, "");
    const subject = /^(?:queue|function|lambda)?$/u.test(named) ? [documentId, ...headings, named].join(" ") : named;
    const value = quantity(config[5]!, config[6]!);
    const property = config[2] === "visibility timeout" ? "visibility-timeout" : config[2] === "timeout" ? "timeout" : "execution-timeout";
    return value === null ? null : fact(subject, property, value, !!config[4]);
  }
  const count = /^(.+?) (retry count|attempt limit|max(?:imum)? attempts) (?:is|was|equals|is set to) (\d+|[a-z]+)$/u.exec(s);
  if (count) {
    const value = quantity(count[3]!);
    return value === null ? null : fact(count[1]!, count[2] === "retry count" ? "retry-count" : "attempt-limit", value);
  }
  const retry = /^(.+?) retries (once|twice|(?:\d+|[a-z]+) times)(?: (.+))?$/u.exec(s);
  if (retry) {
    const value = quantity(retry[2]!.split(" ")[0]!);
    return value === null ? null : fact(retry[1]! + (retry[3] ? " " + retry[3] : ""), "retry-count", value);
  }
  const attempts = /^(.+?) (?:allows|uses|is configured (?:for|with)) (?:up to |at most )?(\d+|[a-z]+) (retry attempts|retries|attempts)$/u.exec(s);
  if (attempts) {
    const value = quantity(attempts[2]!);
    return value === null ? null : fact(attempts[1]!, attempts[3] === "attempts" ? "attempt-limit" : "retry-count", value);
  }
  const passive = /^(.+?) (?:is|are) (not |never )?(handled|processed|owned) by (.+)$/u.exec(s);
  if (passive) return fact(passive[1]!, passive[3] === "owned" ? "owner" : "handler", passive[4]!, !!passive[2]);
  const active = /^(.+?) (?:(does not |doesn't |never )?(handles?|process(?:es)?|owns?)) (.+)$/u.exec(s);
  if (active) {
    // A clause or modal before the verb cannot stand in for the named actor.
    if (!/^[\w'-]+(?: [\w'-]+){0,7}$/u.test(active[1]!) ||
      /\b(?:to|that|and|or|not|is|was|will|would|can|no|nobody|only|did|didn't|does|didn’t)\b/u.test(active[1]!)) return null;
    return fact(active[4]!, active[3]!.startsWith("own") ? "owner" : "handler", active[1]!, !!active[2]);
  }
  const selection = /^(.+?) (does not |doesn't |never )?(?:uses?|selects?|chose|adopted) (.+?) (?:as|for) (?:its |the |an? )?(.+)$/u.exec(s);
  if (selection) {
    const role = entity(selection[4]!);
    return fact(selection[1]! + " " + role, /\bqueue\b/u.test(role) ? "queue" : "technology", selection[3]!, !!selection[2]);
  }
  const queue = /^(.+?) (does not |doesn't |never )?uses? ((?:sqs|kafka|rabbitmq)|(?:[\w-]+ ){1,4}queue)$/u.exec(s);
  return queue ? fact(queue[1]!, "queue", queue[3]!, !!queue[2]) : null;
}
