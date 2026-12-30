/**
 * One run of the apOS command line (scripts/apos.sh): arguments in; what goes
 * to stdout and stderr, and the exit code, out. Two processes use it:
 * apos-cli.mts, which runs one call and exits, and apos-daemon.mts, which stays
 * up between calls. So nothing here reads this process's arguments, folder,
 * stdin or actor: the caller passes its own. Usage: see apos-cli.mts.
 */
import { randomUUID } from "node:crypto";
import type { ZodObject, ZodRawShape, ZodType } from "zod";
import { db } from "@/core/db/client";
import { logCall, type ToolCall } from "./call-log";
import { compactReply } from "./compact";
import { aliasFor, aliasNote, renameFields } from "./field-aliases";
import { describeError, invokeTool } from "./invoke-tool";
import { getAllTools } from "./tool-registry";
import { actorFor, callerId, EXPOSED } from "./tool-surface";

const EXIT = { ok: 0, error: 1, usage: 2, conflict: 3, pending: 4, partial: 5 } as const;

export type CliCall = {
  argv: string[];
  /** The caller's APOS_ACTOR. */
  actor: string;
  /** The agent session the caller runs in, if any: see callerId. */
  session?: string;
  /** The folder the caller works in: projects.find looks there. */
  callerCwd?: string;
  /** What `field=@-` reads. */
  stdin: () => string;
  /** What `field=@path` reads. Throws with the reason, without the field's name. */
  file: (path: string) => string;
  via: ToolCall["via"];
};
export type CliResult = { out: string; err: string; code: number };

/** Ends the run from anywhere in it. */
class Done extends Error {
  constructor(
    readonly kind: keyof typeof EXIT,
    readonly line: string,
  ) {
    super(line);
  }
}

/** One line: newlines in a reason would break a script's `read`. */
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();

/** The field's own schema, under optional / default / nullable wrappers. */
function bare(s: ZodType): { type: string; options?: ZodType[] } {
  let d = (s as unknown as { def: { type: string; innerType?: ZodType; options?: ZodType[] } }).def;
  while (d.innerType && ["optional", "default", "nullable", "readonly", "prefault"].includes(d.type)) {
    d = (d.innerType as unknown as { def: typeof d }).def;
  }
  return d;
}

/** A command-line string as the value the field expects. */
function coerce(field: string, raw: string, s: ZodType): unknown {
  const t = bare(s);
  const types = t.type === "union" ? (t.options ?? []).map((o) => bare(o).type) : [t.type];
  if (types.includes("number") && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (types.includes("boolean") && (raw === "true" || raw === "false")) return raw === "true";
  // A literal takes its own value's type: confirm=true is the boolean true, not "true".
  const literals = (t.type === "union" ? (t.options ?? []).map(bare) : [t]).flatMap((d) => (d.type === "literal" ? ((d as { values?: unknown[] }).values ?? []) : []));
  const lit = literals.find((v) => String(v) === raw);
  if (lit !== undefined) return lit;
  if (types.includes("string") || types.includes("enum") || types.includes("literal")) return raw;
  if (types.some((x) => ["array", "object", "record"].includes(x))) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${field} takes JSON (use ${field}:='[...]')`);
    }
  }
  if (types.includes("number")) throw new Error(`${field} takes a number, not "${raw}"`);
  if (types.includes("boolean")) throw new Error(`${field} takes true or false, not "${raw}"`);
  return raw;
}

function parseArgs(call: CliCall, fields: string[], shape: Record<string, ZodType>, renamed: Set<string>) {
  const out: Record<string, unknown> = {};
  let stdinUsed = false;
  for (const a of fields) {
    const m = /^([A-Za-z_][\w]*)(:?=)([\s\S]*)$/.exec(a);
    if (!m) throw new Error(`"${a}" isn't field=value`);
    const [, given, op, v] = m;
    const field = aliasFor(given, shape, (f) => f in out || fields.some((x) => x.startsWith(`${f}=`) || x.startsWith(`${f}:=`))) ?? given;
    if (field !== given) renamed.add(`\`${given}\` as \`${field}\``);
    if (!(field in shape)) throw new Error(`unknown field "${field}" (fields: ${Object.keys(shape).join(", ")})`);
    if (field in out) throw new Error(`${field} given twice`);
    if (op === ":=") {
      try {
        out[field] = JSON.parse(v);
      } catch {
        throw new Error(`${field}:= needs valid JSON`);
      }
      continue;
    }
    let text = v;
    if (v === "@-") {
      if (stdinUsed) throw new Error("only one field can read stdin");
      stdinUsed = true;
      text = call.stdin();
    } else if (v.startsWith("@@")) text = v.slice(1);
    else if (v.startsWith("@")) {
      try {
        text = call.file(v.slice(1));
      } catch (e) {
        throw new Error(`${field}: ${(e as Error).message.replace("field=@-", `${field}=@-`)}`);
      }
    }
    out[field] = coerce(field, text, shape[field]);
  }
  return out;
}

/**
 * A session ref (t1, m2, ms1…) names a row only inside the call that listed it,
 * and every CLI run is its own session — so drop them, and put the lasting
 * identifier (KEY-N) first where the row has one. Decision refs (D1) are
 * lasting and stay.
 */
function lasting(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(lasting);
  if (!v || typeof v !== "object" || v instanceof Date) return v;
  const o = v as Record<string, unknown>;
  const entries = Object.entries(o)
    .filter(([k, x]) => !(k === "ref" && typeof x === "string" && /^[a-z]{1,2}\d+$/.test(x)))
    .map(([k, x]) => [k, lasting(x)] as const);
  return Object.fromEntries("identifier" in o ? [["identifier", o.identifier], ...entries.filter(([k]) => k !== "identifier")] : entries);
}

/** The one line a script reads for this tool's success. */
function summarize(tool: string, out: Record<string, unknown>): string {
  const pick = (k: string) => out[k] as Record<string, unknown> | undefined;
  if (tool === "tasks.comment" && out.commentId) return String(out.commentId);
  if ((tool === "docs.put" || tool === "docs.patchSection") && pick("written")) return String(pick("written")!.version);
  if (tool === "decisions.record" && (pick("recorded") ?? pick("alreadyRecorded"))) return String((pick("recorded") ?? pick("alreadyRecorded"))!.ref);
  return JSON.stringify(out);
}

/**
 * Calls that read or write files on this Mac, or run git. The kept-running
 * process hands these back, so they run as the caller, with the caller's own
 * rights: a sandboxed agent must not get a file written through it.
 */
export function touchesFiles(argv: string[]): boolean {
  const [tool = "", ...fields] = argv.filter((a) => !FLAGS.has(a));
  return ["attachments.get", "tasks.attach", "projects.setRepo", "projects.create", "tasks.delegate"].includes(tool) || fields.some((f) => /^(files|attachments):?=/.test(f));
}

const FLAGS = new Set(["--json", "--short"]);

async function run(call: CliCall, note: (line: string) => void, seen: { tool: string; actor: string }): Promise<Done> {
  const json = call.argv.includes("--json");
  // Text for an agent to read is short; --json is for scripts and has every field.
  const compact = !json || call.argv.includes("--short");
  const [toolName, ...fields] = call.argv.filter((a) => !FLAGS.has(a));
  const tools = getAllTools().filter((t) => EXPOSED(t.name));
  if (!toolName || toolName === "--help" || toolName === "-h") {
    const usage = `usage: scripts/apos.sh <tool> [field=value | field=@file | field=@- | field:=json ...] [--json] [--short]\ntools: ${tools.map((t) => t.name).join(" ")}`;
    return new Done(toolName ? "ok" : "usage", usage);
  }
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) return new Done("usage", `unknown tool "${toolName}" (scripts/apos.sh --help lists them)`);
  seen.tool = tool.name;

  const schema = (tool.input as ZodObject<ZodRawShape>).strict();
  const renamed = new Set<string>();
  let input: unknown;
  try {
    const parsed = schema.safeParse(renameFields(schema, parseArgs(call, fields, schema.shape as Record<string, ZodType>, renamed), renamed));
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new Error(`${i.path.join(".") || "input"}: ${i.message}`);
    }
    input = parsed.data;
  } catch (e) {
    return new Done("usage", oneLine(e instanceof Error ? e.message : String(e)));
  }

  // Credited like an MCP session: no user present, so approval-tier calls park.
  const sessionId = randomUUID();
  const actor = actorFor(call.actor.trim(), { name: "apos-cli" }, callerId({ session: call.session, actor: call.actor, cwd: call.callerCwd }));
  seen.actor = actor;
  let out: unknown;
  const notices: string[] = [];
  try {
    out = await invokeTool(tool, input, {
      db,
      notices,
      compact,
      callerCwd: call.callerCwd,
      agentName: actor,
      approvalOrigin: { agentId: sessionId, runId: sessionId, agentName: `CLI ${actor}` },
    });
  } catch (e) {
    return new Done("error", oneLine(describeError(e)));
  }

  // Beside the answer, not in it: stdout stays what a script parses.
  const renames = aliasNote(renamed);
  for (const n of renames ? [renames, ...notices] : notices) note(`note: ${oneLine(n)}`);
  out = lasting(out);
  if (compact) out = compactReply(tool.name, out);
  const r = (out ?? {}) as Record<string, unknown>;
  if (r.pending_approval) return new Done("pending", String(r.pending_approval));
  if (r.error === "conflict") return new Done("conflict", oneLine(String(r.message ?? "the version you passed is stale; nothing was written")));
  if (typeof r.error === "string") return new Done("error", oneLine(r.error));
  // tasks.get with `refs`: the items that were found are the answer.
  if (Array.isArray(r.failed) && r.failed.length && Array.isArray(r.items)) {
    for (const f of r.failed as { ref: string; error: string }[]) note(`note: ${oneLine(`${f.ref}: ${f.error}`)}`);
    if (!r.items.length) return new Done("error", oneLine((r.failed as { error: string }[]).map((f) => f.error).join("; ")));
  } else if (Array.isArray(r.failed) && r.failed.length) {
    return new Done("error", oneLine(`${summarize(tool.name, r)} written, but ${r.failed.length} attachment(s) failed: ${JSON.stringify(r.failed)}`));
  }
  const answer = json ? JSON.stringify(out) : summarize(tool.name, r);
  // A batch answers with counts. An item created without a dependency it named
  // counts too: it would show as ready to start.
  const entries = Array.isArray(r.results) ? (r.results as Record<string, unknown>[]) : [];
  const unlinked = entries.filter((e) => Array.isArray(e.notLinked)).length;
  if (typeof r.failed === "number" && (r.failed > 0 || unlinked > 0)) {
    const what = [r.failed > 0 && `${r.failed} of ${entries.length} failed`, unlinked > 0 && `${unlinked} created without a dependency they named`];
    const done = new Done("partial", `${what.filter(Boolean).join(", ")}; stdout has each one's result`);
    return Object.assign(done, { answer });
  }
  return new Done("ok", answer);
}

export async function runCli(call: CliCall): Promise<CliResult> {
  const started = performance.now();
  const seen = { tool: "", actor: "" };
  let err = "";
  const done = await run(call, (line) => void (err += `${line}\n`), seen).catch((e) => new Done("error", oneLine(describeError(e))));
  const { kind, line } = done;
  let out = "";
  if (kind === "usage" && !seen.tool && line.startsWith("usage:")) out = `${line}\n`; // no tool given: the help text, as an error
  else {
    if (kind === "ok" || kind === "pending") out = `${line}\n`;
    if (kind === "partial") out = `${(done as Done & { answer: string }).answer}\n`;
    if (kind !== "ok") err += `${kind}: ${kind === "pending" ? `queued for the user's approval as ${line}` : line}\n`;
  }
  if (seen.tool) {
    logCall({
      tool: seen.tool,
      via: call.via,
      actor: seen.actor || call.actor,
      ms: Math.round(performance.now() - started),
      in: call.argv.reduce((n, a) => n + a.length, 0),
      out: out.length,
      outcome: kind,
    });
  }
  return { out, err, code: EXIT[kind] };
}
