/**
 * Which items a commit message closes — pure, no database.
 *
 * The rule is strict on purpose: a wrongly closed item is worse than one left
 * open. A closing word counts only when the closing statement stands on its
 * own:
 *
 *     [this PR | we] [now | fully | …] closes ZZ-1, ZZ-2 and ZZ-3.
 *
 * It must start its paragraph or list item, or follow a finished sentence, and
 * nothing may come after it but references and further closing statements. In a
 * commit's title it may also stand in brackets at the end: "feat: x (closes
 * ZZ-1)". So there is no list of words that cancel it ("in part", "not yet",
 * "TODO:"): any other word around it means the item stays open. Code, quotes,
 * comments and text introduced by a colon never close anything.
 *
 * Every id that follows a closing word without being closed is `skipped`, and
 * the item gets a note, so nothing is ignored silently.
 */
import { IDENTIFIER_RE, LOOSE_KEY } from "./keys";

const ID = String.raw`[A-Z]{1,5}-\d{1,6}\b`;
const WORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b`;
/** "fix", "close": an order in a commit's title, but just as likely a plan ("next, fix …") in its body. */
const BARE = /^(?:close|fix|resolve)\b/i;
const WHO = String.raw`(?:this(?:\s+(?:pr|pull request|mr|merge request|commit|change|merge|branch|patch|work))?|we)`;
const HOW = String.raw`(?:also|now|finally|fully|completely|hereby)`;
const TYPE = String.raw`(?:build|chore|ci|docs|feat|fix|perf|refactor|style|test)(?:\([^()\n]*\))?!?:`;
const AND = String.raw`(?:\s*(?:,\s*and|,|&)\s*|\s+and\s+)`;

const CLOSING = String.raw`(?:${WHO}\s+)?(?:${HOW}\s+)*(?<word>${WORD})(?::\s*|\s+)(?<ids>${ID}(?:${AND}(?:${WORD}\s+)?${ID})*)`;
const PR_NUMBER = String.raw`(?:\s*\(#\d+\))?`;
const REF_ID = String.raw`(?:${ID}|#\d+\b)`;
const REFERENCE = String.raw`(?:refs?|references|see(?:\s+also)?|part\s+of|relate[sd]?\s+to)\s*:?\s*${REF_ID}(?:${AND}${REF_ID})*(?:\s*\(\w+\))?`;

/** One statement at the start of the text, up to the full stop, line end or text end that finishes it. */
const END = String.raw`(?:\s*[.!;]+(?=\s|$)\s*|[ \t]*\n\s*|\s*$)`;
const CLOSING_FIRST = new RegExp(`^${CLOSING}${PR_NUMBER}${END}`, "i");
const REFERENCE_FIRST = new RegExp(`^${REFERENCE}${END}`, "i");
/** "ZZ-9 fix(engine):" in front of a title's statement. */
const TITLE_PREFIX = new RegExp(`^(?:${ID}:?\\s+)?(?:${TYPE}\\s*)?`, "i");
const TYPED = new RegExp(`^(?:${ID}:?\\s+)?${TYPE}`, "i");
const IN_BRACKETS = new RegExp(`\\(${CLOSING}\\)${PR_NUMBER}[.!]?$`, "i");
/** A title that takes work back, or says it isn't finished: nothing in the message closes. */
const NOT_DONE_TITLE = new RegExp(`^\\W*(?:${ID}:?\\s+)?(?:revert|reopen|wip|draft|todo)`, "i");

/** A closing word and the ids after it, however it is written: what `skipped` reports. */
const SAID = new RegExp(
  `${WORD}[:\\s]+(?:[-+•]\\s+)?(?:(?:only|partly|partially|part of|half of|most of|some of|all of|issues?|items?|tasks?|tickets?|bugs?)\\s+)*(?<ids>${ID}(?:(?:\\s*(?:,|&|/|\\b(?:and|or)\\b)\\s*|\\s+)(?:${WORD}\\s+)?${ID})*)`,
  "gi",
);

const idsIn = (text: string) =>
  [...text.toUpperCase().matchAll(IDENTIFIER_RE)].map((m) => `${m[1]}-${Number(m[2])}`);

/** "Closes [#ZZ-1](https://x)", "**Closes** ZZ-1" → "Closes ZZ-1". */
const plain = (text: string) =>
  text
    .replace(new RegExp(`\\[#?(${ID})\\](?:\\([^()\\n]*\\))?`, "g"), "$1")
    .replace(new RegExp(`(^|[^\\w&/])#(${ID})`, "gm"), "$1$2")
    .replace(/(?<![\w*])[*_]{1,3}(?=[^\s*_])|(?<=[^\s*_])[*_]{1,3}(?![\w*])/g, "");

/** Stands in for removed text, so what is around it never reads as one sentence. */
const GAP = "\u0000";
const OWN_BLOCK = `\n\n${GAP}\n\n`;

/** Code, comments and quoted text talk ABOUT a closing line; they are never one. */
const withoutQuotes = (text: string) =>
  text
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, OWN_BLOCK)
    .replace(/^[ \t]*<!--[\s\S]*?(?:-->[ \t]*$|$(?![\s\S]))/gm, OWN_BLOCK)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, GAP)
    .replace(/<(pre|code|blockquote|del|s|q)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, OWN_BLOCK)
    .replace(/`[^`\n]*`/g, GAP)
    .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, GAP);

interface Block {
  kind: "title" | "text" | "item" | "heading" | "off";
  text: string;
  /** Under a line that ends in a colon, a "Follow-ups" heading, or an unfinished sentence. */
  introduced: boolean;
}

const CREDIT = /^(?:[A-Z][\w-]*-by|Change-Id|Claude-[\w-]+):\s/i;
const LATER = /\b(?:to ?do|next|follow|later|remaining|open|not|future|plan(?:ned)?|before|example|out of scope)/i;
const isShort = (text: string) => text.split(/\s+/).length <= 3 && !/[.!]$/.test(text);

/** Paragraphs, list items and headings, each with whether something introduces it. */
function blocksOf(message: string): Block[] {
  const blocks: Block[] = [];
  let open: Block | null = null;
  let blank = true;
  let listIndent: number | null = null;
  let listIntroduced = false;
  let underLater = false;
  const start = (kind: Block["kind"], text: string, introduced = false) => {
    open = { kind, text, introduced };
    blocks.push(open);
  };
  const introducedByLast = () => {
    const last = blocks.at(-1);
    if (underLater) return true;
    if (!last || last.kind === "heading" || last.kind === "off") return false;
    if (/:$/.test(last.text)) return true;
    if (last.kind === "title") return false;
    if (last.introduced && last.kind === "text" && CLOSING_FIRST.test(last.text)) return true;
    if (last.kind === "text" && isShort(last.text) && LATER.test(last.text)) return true;
    return !blank && last.kind === "text" && !/[.!]$/.test(last.text);
  };
  message.split("\n").forEach((raw, i) => {
    const line = raw.trimEnd();
    if (!line.trim()) {
      blank = true;
      open = null;
      return;
    }
    const code = /^(?: {4}|\t| {1,3}\t)/.test(line);
    const text = line.trim();
    if (CREDIT.test(text)) return;
    const item = !code && line.match(/^(\s*)(?:[-*+•]|\d+[.)])\s+(\[[ xX]\]\s+)?(.*)$/);
    const heading = !code && line.match(/^#{1,6}\s+(.*)$/);
    if (code && open) open.text += `\n${GAP}`;
    else if (code || text.startsWith(">")) start("off", GAP);
    else if (heading) {
      underLater = LATER.test(heading[1]) || /:$/.test(heading[1]);
      listIndent = null;
      start("heading", heading[1]);
      open = null;
    } else if (item) {
      const indent = item[1].length;
      if (listIndent === null) {
        listIndent = indent;
        listIntroduced = introducedByLast();
      }
      start("item", item[3], listIntroduced || indent > listIndent || item[2]?.[1] === " ");
    } else if (open && !(i === 1 && open.kind === "title" && /^[A-Z]/.test(text) && !text.startsWith(GAP))) {
      open.text += `\n${text}`;
    } else {
      listIndent = null;
      start(i === 0 ? "title" : "text", text, i > 0 && introducedByLast());
    }
    blank = false;
  });
  return blocks;
}

/** Where a statement may start: the block's start, and after each finished sentence. */
function starts(text: string): number[] {
  const at = [0];
  for (const m of text.matchAll(/(\S*)[.!]["')\]]*\s+/g)) {
    // "e.g. Closes ZZ-1" is an example, not a new sentence.
    if (/^\W*(?:(?:[a-z]\.)+[a-z]|etc|vs|cf|ex|eg|ie|no|approx)$/i.test(m[1])) continue;
    at.push(m.index + m[0].length);
  }
  return at;
}

/** The ids closed by `text` when, from its start to its end, it is only closing statements and references. */
function statements(text: string, bareToo: boolean): string[] {
  const ids: string[] = [];
  let rest = text;
  while (rest) {
    const closing = rest.match(CLOSING_FIRST);
    if (closing && !bareToo && BARE.test(closing.groups!.word)) return [];
    const hit = closing ?? rest.match(REFERENCE_FIRST);
    if (!hit) return [];
    if (closing) ids.push(...idsIn(closing.groups!.ids));
    rest = rest.slice(hit[0].length);
  }
  return ids;
}

function closedBy(block: Block): string[] {
  if (block.introduced || block.kind === "heading" || block.kind === "off") return [];
  const text = block.text.trim();
  const typed = TYPED.test(text);
  for (const at of starts(text)) {
    const prefix = at === 0 ? text.match(TITLE_PREFIX)![0].length : 0;
    // Longest prefix first: "fix: ZZ-1" is both a type and a closing word.
    for (const from of prefix ? [at + prefix, at] : [at]) {
      const ids = statements(text.slice(from), block.kind === "title" || (typed && from > at));
      if (ids.length) return ids;
    }
  }
  const inBrackets = block.kind === "title" || (block.kind === "item" && typed) ? text.match(IN_BRACKETS) : null;
  return inBrackets ? idsIn(inBrackets.groups!.ids) : [];
}

/**
 * Every identifier a message mentions, which of them it closes, and which it
 * only names after a closing word (`skipped`).
 */
export function scanMessage(message: string): { mentions: string[]; closes: string[]; skipped: string[] } {
  const raw = message.replace(/\r\n?/g, "\n");
  // "T-4" is the loose-item key but also far too common in prose ("T-1000", "COVID-19"-ish noise).
  const mentions = [...new Set([...raw.matchAll(IDENTIFIER_RE)].map((m) => `${m[1]}-${Number(m[2])}`))].filter(
    (id) => !id.startsWith(`${LOOSE_KEY}-`),
  );
  if (!mentions.length) return { mentions, closes: [], skipped: [] };
  const said = new Set([...plain(raw.replace(/[`"“”«»~]/g, "")).matchAll(SAID)].flatMap((m) => idsIn(m.groups!.ids)));
  const blocks = NOT_DONE_TITLE.test(raw) || /^\s*this reverts commit\b/im.test(raw) ? [] : blocksOf(plain(withoutQuotes(raw)));
  const closes = new Set(blocks.flatMap(closedBy));
  return {
    mentions,
    closes: mentions.filter((id) => closes.has(id)),
    skipped: mentions.filter((id) => said.has(id) && !closes.has(id)),
  };
}
