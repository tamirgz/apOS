import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { sql as dsql } from "drizzle-orm";
import { db, sql } from "@/core/db/client";
import { getSetting } from "@/core/app-settings";
import type { ModuleJob } from "@/core/modules/types.server";
import { externalReports } from "./schema";

export const REPORTS_DIR_KEY = "external_reports_dir";
const DEFAULT_REPORTS_DIR = join(homedir(), "AIOS", "agent-reports");
// Overridable so a test can point the scan at a scratch folder.
const claudeJobsDir = () =>
  process.env.AIOS_CLAUDE_JOBS_DIR || join(homedir(), ".claude", "jobs");
const MAX_BODY = 30_000;

export async function getReportsDir(): Promise<string> {
  return (await getSetting(REPORTS_DIR_KEY))?.trim() || DEFAULT_REPORTS_DIR;
}

async function upsertReport(input: {
  source: string;
  kind: "dropbox" | "claude-job";
  title: string;
  body: string;
  reportedAt: Date;
}): Promise<boolean> {
  const [row] = await db
    .insert(externalReports)
    .values(input)
    .onConflictDoUpdate({
      target: externalReports.source,
      set: {
        title: input.title,
        body: input.body,
        reportedAt: input.reportedAt,
        ingestedAt: new Date(),
      },
      // Only re-ingest when the origin actually produced something newer.
      setWhere: dsql`${externalReports.reportedAt} < ${input.reportedAt.toISOString()}::timestamptz`,
    })
    .returning({ id: externalReports.id });
  // A row comes back only on fresh insert or a genuinely-newer update.
  return !!row;
}

function titleFromMarkdown(content: string, fallback: string): string {
  const h1 = content.match(/^#\s+(.+)$/m);
  return (h1 ? h1[1] : fallback).trim().slice(0, 150);
}

/** Intake 1 — drop-box: any .md/.txt/.json file written by an external agent. */
async function scanDropbox(log: (m: string) => void): Promise<number> {
  const dir = await getReportsDir();
  await mkdir(dir, { recursive: true });
  let fresh = 0;
  for (const name of await readdir(dir)) {
    if (!/\.(md|txt|json)$/i.test(name)) continue;
    const file = join(dir, name);
    const s = await stat(file);
    if (!s.isFile() || s.size > 1_000_000) continue;
    const content = (await readFile(file, "utf8")).slice(0, MAX_BODY);
    const isNew = await upsertReport({
      source: `file:${name}`,
      kind: "dropbox",
      title: titleFromMarkdown(content, name.replace(/\.(md|txt|json)$/i, "")),
      body: content,
      reportedAt: new Date(s.mtimeMs),
    });
    if (isNew) {
      fresh++;
      const { notify } = await import("@/core/notify");
      await notify({
        title: `External report: ${name}`,
        body: content.slice(0, 300),
        level: "info",
        source: "external:dropbox",
        href: "/m/agents",
      });
    }
  }
  return fresh;
}

/**
 * A job's `output`/`detail` as readable text. Claude Desktop writes a string
 * most of the time, but a session waiting on a question writes an object
 * (`{ questions: [{ question, … }] }`) — String() of that is "[object Object]".
 */
export function jobText(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v !== "object") return String(v);
  const o = v as Record<string, unknown>;
  if (Array.isArray(o.questions)) {
    const qs = o.questions
      .map((q) => (q && typeof q === "object" ? (q as { question?: unknown }).question : q))
      .filter((q): q is string => typeof q === "string" && q.trim() !== "");
    if (qs.length) return qs.join("\n\n");
  }
  for (const k of ["text", "message", "summary", "detail"]) {
    if (typeof o[k] === "string" && (o[k] as string).trim()) return o[k] as string;
  }
  return JSON.stringify(v, null, 2);
}

/**
 * Intake 2 — Claude Desktop background jobs (~/.claude/jobs/<id>/state.json).
 *
 * Ingested into the Agents page's external-reports list only — never into the
 * notification bell. These are the user's own interactive coding sessions:
 * their state.json flips every time a session stops, waits on a question or
 * hits a usage limit, which raised ~100 bell items a day of development noise
 * ("You've hit your weekly limit", "stopped", "[object Object]").
 */
async function scanClaudeJobs(log: (m: string) => void): Promise<number> {
  let fresh = 0;
  let entries: string[] = [];
  const dir = claudeJobsDir();
  try {
    entries = await readdir(dir);
  } catch {
    return 0; // no jobs dir — nothing to do
  }
  for (const entry of entries) {
    const stateFile = join(dir, entry, "state.json");
    let state: {
      name?: string;
      intent?: string;
      state?: string;
      detail?: unknown;
      output?: unknown;
      updatedAt?: string;
    };
    try {
      state = JSON.parse(await readFile(stateFile, "utf8"));
    } catch {
      continue;
    }
    // Only settled jobs with something to show.
    const body =
      jobText(state.output) ?? (state.state === "working" ? null : jobText(state.detail));
    if (!body) continue;
    const isNew = await upsertReport({
      source: `claude-job:${entry}`,
      kind: "claude-job",
      title: (state.name ?? state.intent ?? entry).slice(0, 150),
      body: body.slice(0, MAX_BODY),
      reportedAt: state.updatedAt ? new Date(state.updatedAt) : new Date(),
    });
    if (isNew) fresh++;
  }
  return fresh;
}

export async function scanExternalReports(
  log: (m: string) => void = () => {},
): Promise<void> {
  const a = await scanDropbox(log);
  const b = await scanClaudeJobs(log);
  if (a + b > 0) {
    await sql.notify("external_reports", String(a + b));
    log(`external reports: ${a} from drop-box, ${b} from claude jobs`);
  }
}

export const externalReportJobs: ModuleJob[] = [
  {
    channel: "external_reports_scan",
    schedule: "*/5 * * * *",
    handle: async () => {
      await scanExternalReports(console.log);
    },
  },
];
