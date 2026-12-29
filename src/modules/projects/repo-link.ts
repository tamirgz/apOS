/**
 * Which project does this repo belong to? Projects store their repo as the user
 * attached it — a folder on this Mac or a git address — while a session knows
 * only where it runs (often a worktree) or its remote. Everything is compared
 * two ways: as a folder, and as a normalised remote ("github.com/owner/name").
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { eq, sql as raw } from "drizzle-orm";
import { sql, type Db } from "@/core/db/client";
import { isLocalPath } from "./repo";
import { projects } from "./schema";

const exec = promisify(execFile);

const folder = (p: string) => {
  const abs = p.trim().replace(/^file:\/\//, "").replace(/^~(?=\/|$)/, homedir());
  const clean = abs.length > 1 ? abs.replace(/\/+$/, "") : abs;
  try {
    return realpathSync(clean);
  } catch {
    return clean;
  }
};
// macOS folders are case-insensitive.
const fold = (p: string) => p.toLowerCase();
const isFolder = (ref: string) => isLocalPath(ref) || ref.startsWith("file://");

/** "github.com/owner/name" for any spelling of a git address; null when it isn't one. */
export function remoteKey(ref: string): string | null {
  const s = ref.trim();
  if (!s || isFolder(s)) return null;
  const m =
    s.match(/^[a-z][a-z+]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i) ?? // https://, ssh://
    s.match(/^(?:[^@/\s]+@)([^:/\s]+):(?!\/\/)(.+)$/) ?? // git@host:owner/name
    s.match(/^([\w-]+(?:\.[\w-]+)+)\/([^\s]+)$/); // github.com/owner/name
  if (!m) {
    // "owner/name" — GitHub's short form.
    return /^[\w.-]+\/[\w.-]+$/.test(s) ? `github.com/${s.replace(/\.git$/i, "")}`.toLowerCase() : null;
  }
  // A page inside the repo (…/tree/main, …/pull/3) still names the repo.
  const path = m[2].replace(/[?#].*$/, "").replace(/\/(?:-\/)?(?:tree|blob|pull|pulls|issues|commit|commits|actions|merge_requests)(?:\/.*)?$/, "");
  return `${m[1]}/${path.replace(/\/+$/, "").replace(/\.git$/i, "")}`.toLowerCase();
}

/** A repo address safe to hand out: any login inside the URL is dropped. */
export function publicRepo(ref: string | null | undefined): string | null {
  const s = ref?.trim();
  return s ? s.replace(/^([a-z][a-z+]*:\/\/)[^@/]*@/i, "$1") : null;
}

async function git(dir: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["-C", dir, ...args], { timeout: 4000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** A folder's own address and, for a worktree, the checkout it was cut from. */
async function describe(dir: string): Promise<{ folders: string[]; remote: string | null }> {
  if (!existsSync(dir)) return { folders: [dir], remote: null };
  const [top, common, origin] = await Promise.all([
    git(dir, "rev-parse", "--show-toplevel"),
    git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    git(dir, "remote", "get-url", "origin"),
  ]);
  const main = common && /\/\.git$/.test(common) ? dirname(common) : null;
  return { folders: [...new Set([dir, top, main].filter((x): x is string => !!x).map(folder))], remote: origin ? remoteKey(origin) : null };
}

export interface RepoMatch {
  id: string;
  name: string;
  key: string | null;
  status: string;
  repoUrl: string | null;
  /** How it was recognised: the same folder, or the same git address. */
  matchedBy: "folder" | "remote";
}

/** Every project whose repo is this folder (or holds it) or this git address; best match first. */
export async function findProjectsByRepo(db: Db, ref: string): Promise<RepoMatch[]> {
  const rows = await db
    .select({ id: projects.id, name: projects.name, key: projects.key, status: projects.status, repoUrl: projects.repoUrl })
    .from(projects)
    .where(raw`coalesce(${projects.repoUrl}, '') <> ''`);
  const want = isFolder(ref.trim()) ? await describe(folder(ref)) : { folders: [], remote: remoteKey(ref) };

  const byFolder: { row: (typeof rows)[number]; len: number }[] = [];
  for (const row of rows) {
    if (!isFolder(row.repoUrl!)) continue;
    const repo = fold(folder(row.repoUrl!));
    if (want.folders.some((f) => fold(f) === repo || fold(f).startsWith(`${repo}/`))) byFolder.push({ row, len: repo.length });
  }
  // A repo nested in another's folder belongs to the inner one.
  if (byFolder.length) {
    const longest = Math.max(...byFolder.map((x) => x.len));
    return byFolder.filter((x) => x.len === longest).map((x) => ({ ...x.row, matchedBy: "folder" as const }));
  }
  if (!want.remote) return [];
  const remotes = await Promise.all(
    rows.map(async (row) => (isFolder(row.repoUrl!) ? (await describe(folder(row.repoUrl!))).remote : remoteKey(row.repoUrl!))),
  );
  return rows.filter((_, i) => remotes[i] === want.remote).map((row) => ({ ...row, matchedBy: "remote" as const }));
}

/** What an agent may attach: an existing git folder on this Mac, or a plain https/ssh address without a login. */
export function checkRepo(ref: string): { url: string } | { error: string } {
  const s = ref.trim();
  if (isFolder(s)) {
    const dir = folder(s);
    return existsSync(join(dir, ".git")) ? { url: dir } : { error: `${dir} is not the top folder of a git repository on this Mac` };
  }
  if (/^https?:\/\/[^@/]*@/i.test(s)) return { error: "That address carries a login. Attach the repo without it, or attach the folder on this Mac." };
  if (/^(https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/i.test(s) && !/\s/.test(s) && remoteKey(s)) return { url: s };
  return { error: "Give an https:// or ssh git address, or the absolute path of a git folder on this Mac" };
}

/** Attach (or, with null, detach) a project's repo; the worker clones it. */
export async function attachRepo(db: Db, id: string, url: string | null): Promise<void> {
  await db
    .update(projects)
    // The old digest, sync status and commit-link ledger describe the old repo
    // (or none) — drop them with it; a new repo gets a link-only baseline scan.
    .set({ repoUrl: url, repoDigest: null, repoDigestAt: null, repoSyncedAt: null, repoSyncError: null, workLinkSha: null, updatedAt: new Date() })
    .where(eq(projects.id, id));
  if (url) await sql.notify("project_repos_sync", id); // worker clones/refreshes
}
