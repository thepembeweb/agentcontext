import { confluenceReadLimits } from "@agentcontext/contracts/confluence-reads";
import { z } from "zod";
import { AtlassianFailure } from "./transport";

const maxBytes = confluenceReadLimits.content * 8;
const maxNodes = 2_000;
const maxDepth = 24;
const node = z.object({
  type: z.string().min(1).max(64),
  attrs: z.record(z.string(), z.unknown()).optional(),
  content: z.array(z.unknown()).max(maxNodes).optional(),
  text: z.string().max(confluenceReadLimits.content).optional(),
  marks: z.array(z.object({ type: z.string().max(64), attrs: z.record(z.string(), z.unknown()).optional() })).max(16).optional()
});
const fail = (): never => { throw new AtlassianFailure("malformed-response"); };
const escape = (value: string) => value.replace(/[\\`*_{}[\]()<>#+.!|~]/gu, "\\$&");

export function normalizeConfluenceContent(raw: string): string {
  if (Buffer.byteLength(raw) > maxBytes) throw new AtlassianFailure("response-limit");
  let document: unknown;
  try { document = JSON.parse(raw); } catch { return fail(); }
  const root = node.extend({ type: z.literal("doc"), version: z.literal(1), content: z.array(z.unknown()).max(maxNodes) }).safeParse(document);
  if (!root.success) return fail();
  let remaining = maxNodes;

  function render(value: unknown, depth: number, code = false): string {
    if (--remaining < 0 || depth > maxDepth) throw new AtlassianFailure("response-limit");
    const parsed = node.safeParse(value);
    if (!parsed.success) return fail();
    const item = parsed.data;
    const children = () => (item.content ?? []).map(child => render(child, depth + 1, code || item.type === "codeBlock"));
    switch (item.type) {
      case "text": {
        if (item.text === undefined || item.content !== undefined) return fail();
        if ([...item.text].some(char => {
          const code = char.charCodeAt(0);
          return code === 127 || (code < 32 && char !== "\t" && char !== "\r" && char !== "\n");
        })) return fail();
        if (code) return item.text;
        const text = escape(item.text.replace(/[\r\n]+/gu, " ").replace(/:/gu, "&#58;"));
        return item.marks?.some(mark => mark.type === "link") ? text + " [link]" : text;
      }
      case "hardBreak": return "\n";
      case "paragraph": return children().join("");
      case "heading": {
        const level = z.number().int().min(1).max(6).safeParse(item.attrs?.level);
        if (!level.success) return fail();
        return "#".repeat(level.data) + " " + children().join("");
      }
      case "bulletList": case "orderedList":
        return children().map((entry, index) => (item.type === "bulletList" ? "- " : (index + 1) + ". ") +
          entry.replace(/\n/gu, "\n  ")).join("\n");
      case "listItem": case "blockquote": return children().join("\n");
      case "codeBlock": {
        const text = children().join("");
        const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(match => match[0].length));
        const fence = "`".repeat(longest + 1);
        return fence + "\n" + text + "\n" + fence;
      }
      case "table": {
        const rows = children();
        if (!rows.length) return "";
        const width = rows[0]!.split(" | ").length;
        return [rows[0]!, Array(width).fill("---").join(" | "), ...rows.slice(1)].map(row => "| " + row + " |").join("\n");
      }
      case "tableRow": return children().join(" | ");
      case "tableCell": case "tableHeader": return children().join(" ").replace(/[\r\n]+/gu, " ");
      case "rule": return "---";
      default: return "";
    }
  }

  const result = root.data.content.map(value => render(value, 1)).filter(Boolean).join("\n\n").trim();
  if (result.length > confluenceReadLimits.content || Buffer.byteLength(result) > confluenceReadLimits.content * 2) {
    throw new AtlassianFailure("response-limit");
  }
  if (!result) return fail();
  return result;
}
