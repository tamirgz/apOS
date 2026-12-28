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
 *     Neither does a keyword that is quoted, in a code block, or in a sentence
 *     about closing ("never write …"): the item gets a note instead.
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
import { IDENTIFIER_RE, LOOSE_KEY } from "./keys";
import { isClosed } from "./schema";

const exec = promisify(execFile);

export interface Commit {
  sha: string;
  author: string;
  subject: string;
  body: string;
  /** Committer date — when it landed (a squash merge's merge time). */
  at?: Date;
}

const CLOSE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[:\s]+((?:[A-Z]{1,5}-\d{1,6}(?:\s*(?:,|and|&)\s*)?)+)/gi;

/** Code, quoted text and quoted lines talk ABOUT a closing line; they are never one. */
const withoutQuotes = (message: string) =>
  message
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, " \u0000 ")
    .replace(/`[^`\n]*`/g, " \u0000 ")
    .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, " \u0000 ")
    .replace(/^\s*>.*$/gm, "");

/** Words before the keyword that make it an example, a condition or a denial. */
const NOT_AN_ORDER =
  /(?:\be\.?g|\bi\.?e|\bexamples?|\bsuch as|\blike|\bnot|\bnever|n['’]t|\bcannot|\bwithout|\bif|\bwhen|\bunless|\buntil|\bbefore|\bsay(?:s|ing)?|\bsaid|\bwrit(?:e|es|ing|ten)|\bquot(?:e|es|ed|ing)|\bkeywords?|\bwords?|\bphrases?|\btexts?|\blines?)[\s.,:;–—(\[-]*$/i;
/** What may stand right before the keyword: nothing, a list marker, punctuation, or a short lead-in ("this PR closes"). */
const LEAD_IN =
  /(?:^\s*(?:[-*+•]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?|[.!?;:,()[\]|/+&–—-]\s*|\b(?:this|it|that|which|and|also|now|finally|fully|(?:this|the)\s+(?:pr|pull request|mr|commit|change|merge|branch|patch|work))\s+)[*_]*$/i;

/**
 * Every identifier a message mentions, which of them it closes, and which it
 * only TALKS about closing (`skipped`): a closing word counts where it is a
 * statement of its own, not inside code, a quote, or an example. A message
 * explaining "write Closes KEY-1" used to finish the item it named.
 */
export function scanMessage(message: string): { mentions: string[]; closes: string[]; skipped: string[] } {
  const mentions = [...new Set([...message.matchAll(IDENTIFIER_RE)].map((m) => `${m[1]}-${Number(m[2])}`))]
    // "T-4" is the loose-item key but also far too common in prose ("T-1000", "COVID-19"-ish noise).
    .filter((id) => !id.startsWith(`${LOOSE_KEY}-`));
  const ids = (list: string) => [...list.toUpperCase().matchAll(IDENTIFIER_RE)].map((id) => `${id[1]}-${Number(id[2])}`);
  const said = new Set([...message.matchAll(CLOSE_RE)].flatMap((m) => ids(m[1])));
  const closes = new Set<string>();
  const text = withoutQuotes(message);
  for (const m of text.matchAll(CLOSE_RE)) {
    const before = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
    if (NOT_AN_ORDER.test(before) || !LEAD_IN.test(before)) continue;
    for (const id of ids(m[1])) closes.add(id);
  }
  return {
    mentions,
    closes: mentions.filter((id) => closes.has(id)),
    skipped: mentions.filter((id) => said.has(id) && !closes.has(id)),
  };
}

const SEP_FIELD = "\x1f";
const SEP_REC = "\x1e";

export function parseLog(out: string): Commit[] {
  return out
    .split(SEP_REC)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [sha, author, at, subject, body] = r.split(SEP_FIELD);
      const when = new Date(at ?? "");
      return { sha, author, subject: subject ?? "", body: (body ?? "").trim(), ...(Number.isNaN(+when) ? {} : { at: when }) };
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
    ["-C", dir, "log", `--format=%H${SEP_FIELD}%an${SEP_FIELD}%cI${SEP_FIELD}%s${SEP_FIELD}%b${SEP_REC}`, ...range],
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
    const { mentions, closes, skipped } = scanMessage(`${c.subject}\n${c.body}`);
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
          `Commit ${short} names this item after a closing word, but inside a quote, code, an example or a sentence, so the item stays open. To close it from a commit, put the closing word and the id on a line of their own.`,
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
