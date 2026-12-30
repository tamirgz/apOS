/**
 * The short reply shape, for agents that read a reply as text and pay for
 * every character. Opt-in (AiToolContext.compact): the MCP server sets it for
 * the agent apps it knows, the CLI unless --json is given. Scripts that parse
 * a reply keep the full shape, where every field is always present.
 */

/** Empty values say nothing an absent field doesn't. `false` and 0 are kept: they can be the answer. */
const isEmpty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0);

/** One row without its empty fields, and without its raw id when it has a name to be called by. */
export function leanRow<T extends object>(row: T): Partial<T> {
  const named = "identifier" in row ? !!row.identifier : "ref" in row && !!row.ref;
  return Object.fromEntries(
    Object.entries(row).filter(([k, v]) => !isEmpty(v) && !(k === "id" && named) && !(k === "hasParent" && v === false)),
  ) as Partial<T>;
}

const leanRows = (rows: unknown[]) => rows.map((r) => (r && typeof r === "object" && !Array.isArray(r) && !(r instanceof Date) ? leanRow(r) : r));

/** A `*.list` reply (bare rows, or a page's {items, total, next}) in the short shape; any other reply as it is. */
export function compactReply(tool: string, out: unknown): unknown {
  if (!tool.endsWith(".list")) return out;
  if (Array.isArray(out)) return leanRows(out);
  if (out && typeof out === "object" && Array.isArray((out as { items?: unknown }).items)) {
    return { ...out, items: leanRows((out as { items: unknown[] }).items) };
  }
  return out;
}

/** Agent apps read replies as text. Any other MCP client may be a script that parses them. */
export const readsAsText = (client: { name?: string } | undefined) =>
  /^(claude|codex|cursor|local-agent-mode|windsurf|vscode|visual studio code|opencode|gemini|qwen|droid|zed)/i.test((client?.name ?? "").trim());
