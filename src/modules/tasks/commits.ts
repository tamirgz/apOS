/**
 * Commit ↔ work-item linking. Scans the main line of each attached repo's
 * read-only cache clone for identifiers like ETHOS-12 in commit messages
 * (merge commits included):
 *   - any mention            → a "commit" link on the item
 *   - "fixes / closes / resolves ETHOS-12" → the item is closed (done), as of
 *     the commit's date — so a merged PR whose title or body says it closes
 *     the item finishes it within one sweep. Only an item of a project that
 *     owns the repo can be closed: another repo quoting "Closes ES-12" (an
 *     example in apOS's own commits) links, never closes.
 *     A closing word that isn't a statement of its own, or stands in a message
 *     that says work remains (the rules are in closing.ts), closes nothing: the item gets a note instead.
 *
 * Each sweep fetches the source first (refs only — the clone's checkout is
 * project_repos_sync's), so a merge is seen minutes after it lands, not after
 * the nightly refresh.
 *
 * Ledger: projects.work_link_sha = the last HEAD scanned, advanced by
 * compare-and-swap so concurrent sweeps can't double-process a range. The
 * first scan of a repo links recent history but never closes anything.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Db } from "@/core/db/client";
import { projects } from "@/modules/projects/schema";
import { usableRepoPath } from "@/modules/projects/repo";
import { addComment, addLink, findByIdentifier, updateWorkItem } from "./core";
import { scanMessage } from "./closing";
import { isClosed } from "./schema";

const exec = promisify(execFile);

export interface Commit {
  sha: string;
  author: string;
  subject: string;
  body: string;
  /** The message as it was written. `subject` can't stand in for it: git joins the lines of the first paragraph there. */
  message?: string;
  /** Committer date — when it landed (a squash merge's merge time). */
  at?: Date;
}

/** The whole message: as written, or its title and body apart. */
export const commitMessage = (c: Pick<Commit, "subject" | "body" | "message">) => c.message ?? `${c.subject}\n\n${c.body}`;

const SEP_FIELD = "\x1f";
const SEP_REC = "\x1e";

export function parseLog(out: string): Commit[] {
  return out
    .split(SEP_REC)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [sha, author, at, subject, body, message] = r.split(SEP_FIELD);
      const when = new Date(at ?? "");
      return { sha, author, subject: subject ?? "", body: (body ?? "").replace(/^(?:[ \t]*\n)+/, "").trimEnd(), ...(message ? { message: message.trimEnd() } : {}), ...(Number.isNaN(+when) ? {} : { at: when }) };
    })
    .filter((c) => /^[0-9a-f]{40}$/.test(c.sha));
}

// Never let git block on a credential prompt in the non-interactive worker.
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/**
 * Merge commits are read too: a "Merge branch …" commit whose message says
 * "Closes DOM-15" is how a non-squash merge finishes its items (Domainize's
 * 113560f closed nothing while merges were skipped).
 */
export async function gitLog(dir: string, range: string[]): Promise<Commit[]> {
  const { stdout } = await exec(
    "git",
    ["-C", dir, "log", `--format=%H${SEP_FIELD}%an${SEP_FIELD}%cI${SEP_FIELD}%s${SEP_FIELD}%b${SEP_FIELD}%B${SEP_REC}`, ...range],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return parseLog(stdout);
}

/**
 * The source's main line as of now: fetch (refs only, never the checkout),
 * then origin/main, else origin/master, else HEAD. A failed fetch (offline, a
 * private remote) falls back to what the clone already has.
 */
async function mainLineHead(dir: string): Promise<string | null> {
  await exec("git", ["-C", dir, "fetch", "--quiet", "--prune", "origin"], { env: GIT_ENV, timeout: 60_000 }).catch(() => {});
  for (const ref of ["refs/remotes/origin/main", "refs/remotes/origin/master", "HEAD"]) {
    try {
      const { stdout } = await exec("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (stdout.trim()) return stdout.trim();
    } catch {
      // not there — try the next
    }
  }
  return null;
}

/** A browsable commit URL for GitHub-style remotes; null for local-path repos. */
export function commitUrl(repoUrl: string | null, sha: string): string | null {
  const m = repoUrl?.trim().match(/^(?:https?:\/\/|git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/);
  if (!m || repoUrl!.startsWith("/") || repoUrl!.startsWith("~")) return null;
  return `https://${m[1]}/${m[2].replace(/^[^@]+@/, "")}/commit/${sha}`;
}

export interface LinkResult {
  linked: number;
  closed: number;
}

/**
 * Apply one batch of commits. `allowClose` is false for the baseline scan;
 * `closeProjectRefs` are the projects whose items this repo may close.
 */
export async function applyCommits(
  db: Db,
  commits: Commit[],
  opts: { repoUrl: string | null; allowClose: boolean; closeProjectRefs: string[] },
): Promise<LinkResult> {
  let linked = 0;
  let closed = 0;
  // Oldest first, so a "reopen then fix again" sequence ends in the right state.
  for (const c of [...commits].reverse()) {
    const { mentions, closes, skipped } = scanMessage(commitMessage(c));
    for (const identifier of mentions) {
      const item = await findByIdentifier(db, identifier);
      if (!item) continue;
      const short = c.sha.slice(0, 7);
      const row = await addLink(db, item.id, {
        kind: "commit",
        ref: c.sha,
        title: c.subject.slice(0, 200),
        url: commitUrl(opts.repoUrl, c.sha),
      });
      if (!row) continue; // already linked — never re-close on a rescan
      linked++;
      const own = !!item.projectRef && opts.closeProjectRefs.includes(item.projectRef);
      if (opts.allowClose && own && closes.includes(identifier) && !isClosed(item.status)) {
        await updateWorkItem(db, item.id, { status: "done", completedAt: c.at }, "system:commit");
        const open = (item.acceptance ?? []).filter((a) => !a.done);
        const unmet = open.length
          ? `\n\n${open.length} acceptance ${open.length === 1 ? "criterion was" : "criteria were"} still open:\n${open.map((a) => `- ${a.text}`).join("\n")}`
          : "";
        await addComment(db, item.id, `Closed by commit ${short} (${c.author}): ${c.subject}${unmet}`, "system:commit");
        closed++;
      } else if (opts.allowClose && own && skipped.includes(identifier) && !isClosed(item.status)) {
        await addComment(
          db,
          item.id,
          `Commit ${short} names this item after a closing word, but not as a statement of its own, or the message says work remains (such as "part 1 of 3" or "Do not merge yet"). So the item stays open. To close it from a commit, put the closing word and the id alone in a paragraph, in a message that doesn't say work remains.`,
          "system:commit",
        );
      }
    }
  }
  return { linked, closed };
}

/** Sweep every project with an attached repo. Idempotent per commit. */
export async function linkCommits(db: Db): Promise<LinkResult & { repos: number }> {
  const rows = await db
    .select({ id: projects.id, repoUrl: projects.repoUrl, ledger: projects.workLinkSha })
    .from(projects)
    .where(isNotNull(projects.repoUrl));
  const total = { linked: 0, closed: 0, repos: 0 };
  const repoKey = (url: string | null) => url?.trim().replace(/\.git$|\/+$/g, "") ?? "";
  for (const p of rows) {
    const dir = usableRepoPath(p.id, p.repoUrl);
    if (!dir) continue;
    const head = await mainLineHead(dir);
    if (!head || head === p.ledger) continue;

    // Claim the range first (CAS on the ledger we observed).
    const claimed = await db
      .update(projects)
      .set({ workLinkSha: head })
      .where(and(eq(projects.id, p.id), p.ledger ? eq(projects.workLinkSha, p.ledger) : isNull(projects.workLinkSha)))
      .returning({ id: projects.id });
    if (!claimed.length) continue;
    total.repos++;

    let commits: Commit[];
    let allowClose = true;
    if (!p.ledger) {
      commits = await gitLog(dir, ["-n", "300", head]);
      allowClose = false;
    } else {
      // A rewritten history (force-push) loses the old sha — fall back to a
      // link-only look at recent commits rather than guessing.
      commits = await gitLog(dir, ["-n", "500", `${p.ledger}..${head}`]).catch(async () => {
        allowClose = false;
        return gitLog(dir, ["-n", "50", head]);
      });
    }
    const closeProjectRefs = rows.filter((o) => repoKey(o.repoUrl) === repoKey(p.repoUrl)).map((o) => `projects:${o.id}`);
    const r = await applyCommits(db, commits, { repoUrl: p.repoUrl, allowClose, closeProjectRefs });
    total.linked += r.linked;
    total.closed += r.closed;
  }
  return total;
}
