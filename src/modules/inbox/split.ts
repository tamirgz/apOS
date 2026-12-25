import { parseQuick } from "@/modules/tasks/parse";
import { parseWhen, startOf } from "@/modules/today/when";
import type { TaskPriority } from "@/modules/tasks/schema";

/**
 * Split a brain dump into one row per line, with what the line itself says: its
 * project, day and priority. Pure, so the rows show at once; the local model only
 * fills in the kind and project afterwards (/api/inbox/suggest).
 */

export type RowKind = "task" | "idea" | "note";
export const ROW_KINDS: RowKind[] = ["task", "idea", "note"];
/** More lines than this is a document, not a dump. */
export const MAX_ROWS = 60;

export interface DumpProject {
  id: string;
  name: string;
  key: string | null;
}

export interface DumpRow {
  title: string;
  kind: RowKind;
  projectId: string | null;
  /** "YYYY-MM-DD", the due day. */
  day: string | null;
  /** Minutes from midnight, when the line named a time. */
  time: number | null;
  priority: TaskPriority | null;
  labels: string[];
  estimate: number | null;
}

const BULLET = /^\s*(?:[-*•–—]\s+|\d{1,3}[.)]\s+|[-*]?\s*\[[ xX]?\]\s*)+/;
const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const dumpLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(BULLET, "").trim())
    .filter((l) => /[\p{L}\p{N}]/u.test(l));

/** The project a line names: its key (+ES or "ES") or its whole name, longest first. */
export function projectIn(line: string, projects: DumpProject[], key?: string): string | null {
  if (key) return projects.find((p) => p.key?.toUpperCase() === key)?.id ?? null;
  const byName = projects
    .filter((p) => p.name.trim().length >= 3)
    .sort((a, b) => b.name.length - a.name.length)
    .find((p) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(p.name.trim())}(?![\\p{L}\\p{N}])`, "iu").test(line));
  if (byName) return byName.id;
  // A bare key counts only in capitals: "ES" is a project, "es" is a word.
  return projects.find((p) => p.key && new RegExp(`(?<![\\p{L}\\p{N}])${escape(p.key)}(?![\\p{L}\\p{N}])`, "u").test(line))?.id ?? null;
}

export function splitDump(text: string, projects: DumpProject[], now: Date): DumpRow[] {
  return dumpLines(text).map((line) => {
    const quick = parseQuick(line, now);
    const when = parseWhen(quick.title || line, now);
    // A length or a repeat has no field on an item, so those words stay in the title.
    const keep = when.repeat || when.minutes;
    const day = when.repeat ? null : (quick.dueAt ?? when.day ?? startOf(when, now));
    const idea = /^(?:idea|what if)\b[:\s]*/i;
    const note = /^note\b\s*:\s*/i;
    const kind: RowKind = idea.test(line) ? "idea" : note.test(line) ? "note" : "task";
    // "What if …" is the idea itself; "Idea:" and "Note:" are only labels.
    const title = ((keep ? quick.title : when.title) || line).replace(/^(?:idea|note)\s*:\s*/i, "");
    return {
      title,
      kind,
      projectId: projectIn(line, projects, quick.projectKey),
      day: day ? isoDay(day) : null,
      time: day ? (when.time ?? null) : null,
      priority: quick.priority ?? null,
      labels: quick.labels,
      estimate: quick.estimate ?? null,
    };
  });
}

export interface Suggestion {
  kind?: RowKind;
  projectId?: string;
}

/**
 * Read the model's answer: one "number|kind|project number" per line. Anything
 * that isn't a known row, kind or project is dropped, never guessed at.
 */
export function readSuggestions(answer: string, rows: number, projects: DumpProject[]): Record<number, Suggestion> {
  const out: Record<number, Suggestion> = {};
  for (const m of answer.matchAll(/^\W*(\d{1,3})\s*\|\s*(task|idea|note)\s*\|\s*P?(\d{1,3})\b/gim)) {
    const row = Number(m[1]) - 1;
    if (row < 0 || row >= rows) continue;
    const project = projects[Number(m[3]) - 1];
    out[row] = { kind: m[2].toLowerCase() as RowKind, ...(project ? { projectId: project.id } : {}) };
  }
  return out;
}
