import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import type { AiToolContext, AiToolDef } from "@/core/modules/types.server";
import { sql } from "@/core/db/client";
import { getProjectCockpit, getProjectTasks } from "./queries";
import { boundProjectId, resolveProjectByName } from "./subject";
import { usableRepoPath } from "./repo";
import { attachRepo, checkRepo, findProjectsByRepo, publicRepo } from "./repo-link";
import { sameMove, STALE_ADVICE_DAYS } from "./advice";
import { projectFiles, projects, PROJECT_HEALTHS, PROJECT_STATUSES } from "./schema";
import { isClosed } from "../tasks/schema";
import { ensureProjectKey } from "@/modules/tasks/core";

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d: Date | null) =>
  d === null ? null : Math.floor((Date.now() - d.getTime()) / DAY);

/** Days since the focused project's repo last committed (null: no repo / git failed). */
async function lastCommitDaysAgo(projectId: string, db: typeof import("@/core/db/client").db) {
  try {
    const [p] = await db.select({ repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, projectId));
    const dir = usableRepoPath(projectId, p?.repoUrl ?? null);
    if (!dir) return null;
    const { stdout } = await promisify(execFile)("git", ["-C", dir, "log", "-1", "--format=%ct"]);
    const ts = Number(stdout.trim());
    return ts ? Math.floor((Date.now() - ts * 1000) / DAY) : null;
  } catch {
    return null;
  }
}

/**
 * Quality gate for an advisor brief (A2 for insights) — a cheap LOCAL judge.
 * GROUNDED = cites specific evidence + a concrete move; GENERIC = vague
 * boilerplate. Lenient (only fails clear boilerplate) and best-effort: returns
 * null if the judge is unavailable, so it NEVER blocks the run on infra.
 */
async function verifyBriefGrounded(
  state: string,
  recommendation: string,
): Promise<boolean | null> {
  try {
    // Model is the `insight.verify` route — configurable in Settings; a cheap
    // local judge by default.
    const { resolveRoute } = await import("@/core/ai/routing");
    const { db } = await import("@/core/db/client");
    const route = await resolveRoute("insight.verify");
    let text = "";
    for await (const ev of route.provider.run({
      system:
        "You gate a project-advisor brief for QUALITY. GROUNDED = it cites specific evidence (a named task, a number, days idle, a recent commit, a concrete blocker) AND gives a concrete next move. GENERIC = vague boilerplate ('keep up the good work', 'stay focused', 'continue making progress') with no specifics. Be lenient — only say GENERIC when it is clearly vague. Answer with ONE word: GROUNDED or GENERIC.",
      messages: [
        { role: "user", content: `STATE: ${state}\nRECOMMENDATION: ${recommendation}` },
      ],
      tools: [],
      toolCtx: { db },
      model: route.model,
      maxTurns: 1,
      track: { source: "gate", label: "insight verify" },
    })) {
      if (ev.type === "done") text = ev.text;
    }
    if (/\bGENERIC\b/i.test(text) && !/\bGROUNDED\b/i.test(text)) return false;
    return true;
  } catch {
    return null;
  }
}

/**
 * A project's recent commits as dated lines, for readRepo and for a
 * repo-focused focusNext. Surfaces a git failure instead of swallowing it into
 * an empty string: a license gate ("agree to the Xcode license"), a bad
 * network, or dubious ownership makes `git log` throw, and a silent "" is
 * indistinguishable from "repo has no commits" — which sends the agent down the
 * "nothing to digest" path and only shows up later as an opaque "no digest
 * recorded" run failure. Reporting the error lets the agent (and the run
 * transcript) name the real cause on the spot.
 */
async function readRepoLog(
  db: AiToolContext["db"],
  projectId: string,
): Promise<
  | { attached: false }
  | { attached: true; dir: string; recentCommits: string; gitError: string | null }
> {
  const [p] = await db
    .select({ repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.id, projectId));
  const dir = usableRepoPath(projectId, p?.repoUrl ?? null);
  if (!dir) return { attached: false };
  const exec = promisify(execFile);
  let recentCommits = "";
  let gitError: string | null = null;
  try {
    // Dated lines, so "nothing new" is a fact the model reads, not a guess.
    // A commit that names ANOTHER project (its key, e.g. "ETHOS-578") was
    // done here for that project — tagged so its work isn't mistaken for
    // this project's own roadmap.
    const raw = (
      await exec("git", ["-C", dir, "log", "-20", "--format=%h %as %s%x00%b%x1e"], {
        maxBuffer: 4 * 1024 * 1024,
      })
    ).stdout;
    const others = await db
      .select({ key: projects.key, name: projects.name })
      .from(projects)
      .where(and(ne(projects.id, projectId), isNotNull(projects.key)));
    const keyRes = others
      .filter((o) => o.key && o.key.length >= 3)
      .map((o) => ({ name: o.name, re: new RegExp(`\\b${o.key!.replace(/[^A-Z0-9]/gi, "")}(-\\d+)?\\b`) }));
    recentCommits = raw
      .split("\x1e")
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const [line, body = ""] = c.split("\x00");
        const hit = keyRes.filter((k) => k.re.test(`${line}\n${body}`)).map((k) => k.name);
        return hit.length ? `${line}  [names ${hit.join(", ")} — work for that project]` : line;
      })
      .join("\n");
  } catch (e) {
    gitError = (e instanceof Error ? e.message : String(e))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
  }
  return { attached: true, dir, recentCommits, gitError };
}

/**
 * Projects a health sweep (focusRequireHealth) has not judged yet: never
 * focused, or focused without a setHealth. The executor resumes a sweep that
 * ended with any left, so a model that stops early can't leave them stale.
 */
export function unjudgedProjects(ctx: AiToolContext): string[] {
  const cur = ctx.subjectCursor;
  if (!ctx.focusRequireHealth || cur?.kind !== "project") return [];
  return cur.items.filter((i) => !cur.healthWritten?.has(i.id)).map((i) => i.name);
}

export const projectTools: AiToolDef[] = [
  {
    name: "projects.create",
    description:
      "Create a new project. Use for any multi-task effort the user wants to track.",
    input: z.object({
      name: z.string().min(1).describe("Short project name"),
      description: z
        .string()
        .optional()
        .describe("One-line summary of the project's goal"),
      repo: z.string().optional().describe("Attach this repo now: a git folder on this Mac (absolute path) or an https/ssh git address"),
    }),
    async execute(input, { db }) {
      const repo = input.repo ? checkRepo(input.repo) : null;
      if (repo && "error" in repo) return repo;
      if (repo) {
        const [taken] = await findProjectsByRepo(db, repo.url);
        if (taken) return { error: `That repo already belongs to project "${taken.name}" (${taken.key}); use that project` };
      }
      const [row] = await db
        .insert(projects)
        .values({
          name: input.name,
          description: input.description ?? null,
        })
        .returning();
      // The key prefixes its work-item identifiers (KEY-12) — derive it now so callers can use it.
      const key = await ensureProjectKey(db, row.id);
      if (repo) await attachRepo(db, row.id, repo.url);
      return { created: { id: row.id, name: row.name, key, ...(repo ? { repo: repo.url } : {}) } };
    },
  },
  {
    name: "projects.list",
    description:
      "List projects with their L2 cockpit rollup: status, goal, next action, resolved health + reason, open/done/overdue task counts, and days since last activity. This is the world model — read it before deciding what needs attention.",
    input: z.object({}),
    async execute(_input, { db }) {
      const rows = await getProjectCockpit(db);
      return rows.map((p) => ({
        id: p.id,
        name: p.name,
        key: p.key,
        status: p.status,
        goal: p.goal,
        repo: publicRepo(p.repoUrl),
        nextAction: p.nextAction,
        nextActionSource: p.nextActionSource,
        health: p.resolvedHealth.health,
        healthReason: p.resolvedHealth.reason,
        healthSource: p.resolvedHealth.source,
        tasks: {
          open: p.taskCounts.open,
          done: p.taskCounts.done,
          overdue: p.taskCounts.overdue,
        },
        notes: p.noteCount,
        daysSinceActivity: daysAgo(p.lastActivityAt),
      }));
    },
  },
  {
    name: "projects.focusNext",
    // Stateful iterator: identical args ({}) advance the backbone's cursor to the
    // NEXT project, so the loop-guard must never memoize or rate-cap it (doing so
    // froze every focusNext sweep on its first project — see PR).
    repeatable: true,
    description:
      "Iterate your active projects ONE at a time. Each call focuses the next active project — the backbone picks it, you never choose or type an id — and returns its full read: goal, health, task counts, days idle, and its open tasks. Do your per-project work on the focused project (projects.setHealth / setGoal / setNextAction / setAdvisorBrief / recordRepoDigest / attention.raise all target it automatically, with NO id argument), then call projects.focusNext again. Returns { done: true } once every active project has been visited. Pass { withRepo: true } for a repo-focused run (e.g. recording repo digests) to iterate ONLY projects that have a code repo — so you never land on one with nothing to read. This is the ONLY correct way to loop projects: because you never handle an id, a judgement can never land on the wrong project.",
    input: z.object({
      withRepo: z
        .boolean()
        .optional()
        .describe(
          "Only iterate projects that have a code repo attached — for repo-focused runs, so you never land on a project with nothing to read.",
        ),
      changedOnly: z
        .boolean()
        .optional()
        .describe(
          "Only iterate projects whose tasks/notes/activity moved since their LAST advisor brief — unchanged projects keep their existing brief and are skipped. For an incremental advisor sweep so it stays fast as the project count grows. (The advisor agent sets this automatically.)",
        ),
    }),
    async execute(input, ctx) {
      // Build the queue once: the backbone owns the SET (active projects) and
      // the ORDER, so the model iterates without ever selecting an entity. The
      // withRepo filter (set on the first call) narrows the set to projects with
      // an attached repo, so a repo-only run never has to skip empties.
      if (!ctx.subjectCursor) {
        const all = await getProjectCockpit(ctx.db);
        // Areas of development (Home & Family, Personal Growth…) are standing
        // buckets, not deliverables — no health to judge, no brief to write.
        // Sweeping them only manufactured generic coaching cards.
        let active = all.filter((p) => p.status === "active" && p.kind !== "area");
        if (input.withRepo) {
          const repoIds = new Set(
            (
              await ctx.db
                .select({ id: projects.id })
                .from(projects)
                .where(and(isNotNull(projects.repoUrl), ne(projects.repoUrl, "")))
            ).map((r) => r.id),
          );
          active = active.filter((p) => repoIds.has(p.id));
        }
        // Incremental advisor sweep (ctx flag from the executor, or an explicit
        // arg for chat): re-brief only projects whose material moved since their
        // last brief. A project never briefed (advisorUpdatedAt null) always
        // qualifies; one whose newest activity predates its brief is skipped and
        // keeps that brief. lastActivityAt already folds task/note/attention
        // activity + projects.updatedAt, and setAdvisorBrief does NOT bump
        // updatedAt, so writing a brief can't re-arm a project for the next run.
        if (ctx.focusChangedOnly || input.changedOnly) {
          active = active.filter((p) => {
            if (!p.advisorUpdatedAt) return true; // never briefed
            const since = p.advisorUpdatedAt;
            // Project-management activity OR the code moving (repoDigestAt, bumped
            // when Repo watcher digests new commits) counts as change — the
            // advisor grounds its brief in readRepo, so a code-only advance must
            // re-brief too, not just task/note edits.
            return (
              (p.lastActivityAt !== null && p.lastActivityAt > since) ||
              (p.repoDigestAt !== null && p.repoDigestAt > since)
            );
          });
        }
        const items = active.map((p) => {
          // With nothing else to show, the cockpit falls back to the advisor's own
          // last recommendation as the next action. Never hand that back as the
          // user's plan: re-read as fact, it renewed itself every run (AIOS carried
          // "Write MILESTONE.md" for two weeks that way). Name it as the agent's
          // own earlier advice, with its age.
          const own = p.nextActionSource === "advisor";
          const age = daysAgo(p.advisorNextSince ?? p.advisorUpdatedAt);
          const earlierSuggestion = p.advisorNext
            ? {
                text: p.advisorNext,
                firstMadeDaysAgo: age,
                note:
                  age !== null && age >= STALE_ADVICE_DAYS
                    ? `Your own advice from ${age} days ago, never acted on. Do not make it again — base the next move on the current evidence only.`
                    : "Your own earlier advice — not a plan the user chose. Keep it only if today's evidence still calls for it.",
              }
            : undefined;
          return {
            id: p.id,
            name: p.name,
            read: {
              name: p.name,
              description: p.description,
              goal: p.goal,
              nextAction: own ? null : p.nextAction,
              ...(earlierSuggestion && { earlierSuggestion }),
              health: p.resolvedHealth.health,
              healthReason: p.resolvedHealth.reason,
              tasks: {
                open: p.taskCounts.open,
                done: p.taskCounts.done,
                overdue: p.taskCounts.overdue,
              },
              notes: p.noteCount,
              daysSinceActivity: daysAgo(p.lastActivityAt),
            } as Record<string, unknown>,
          };
        });
        ctx.subjectCursor = { kind: "project", items, index: 0, withRepo: !!input.withRepo };
      }
      const cur = ctx.subjectCursor;
      // Health-write guard: an agent that iterates projects AND writes health
      // (focusRequireHealth) must record health for the CURRENTLY-focused project
      // before advancing — otherwise it can focus a project and silently skip it,
      // freezing its stored health and its deck card. Runs before both the
      // done-check and the advance, so it also covers the final project. The
      // focused subject stays put, so the model's next setHealth targets it.
      if (ctx.focusRequireHealth && cur.index >= 1) {
        const prev = cur.items[cur.index - 1];
        if (prev && !cur.healthWritten?.has(prev.id)) {
          return {
            needsHealth: true,
            focused: prev.name,
            message: `Record projects.setHealth for '${prev.name}' before advancing — every project you focus must get a health judgement. The focused project is still '${prev.name}'.`,
            // The evidence again: a resumed run starts a fresh context, and
            // without it the model judged a project it had not seen.
            ...(cur.lastFocus && { project: cur.lastFocus }),
          };
        }
      }
      if (cur.index >= cur.items.length) {
        ctx.subject = null;
        return { done: true, visited: cur.items.length };
      }
      const it = cur.items[cur.index++];
      ctx.subject = { kind: "project", id: it.id, name: it.name };
      // Code projects move in commits, not tasks: fold the newest commit into
      // "days idle" so a repo shipping PRs daily isn't read as dormant because
      // its work items stopped. Best-effort — git failing leaves the task signal.
      if (!("daysSinceCommit" in it.read)) {
        const commitDays = await lastCommitDaysAgo(it.id, ctx.db);
        if (commitDays !== null) {
          const prev = it.read.daysSinceActivity as number | null;
          it.read.daysSinceCommit = commitDays;
          it.read.daysSinceActivity = prev === null ? commitDays : Math.min(prev, commitDays);
        }
      }
      // Attach the focused project's tasks so the model has real evidence
      // (titles, priority, due dates) without ever handling a project id. Open
      // tasks feed the derived next-action; the recently-completed ones let the
      // pulse suggest a next step when nothing is open.
      const all = await getProjectTasks(it.id, ctx.db);
      const openTasks = all
        .filter((t) => !isClosed(t.status))
        .slice(0, 20)
        .map((t) => ({
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueAt: t.dueAt,
        }));
      const recentlyCompleted = all
        .filter((t) => t.status === "done")
        .sort(
          (a, b) =>
            (b.completedAt ? +new Date(b.completedAt) : 0) -
            (a.completedAt ? +new Date(a.completedAt) : 0),
        )
        .slice(0, 8)
        .map((t) => ({ title: t.title, completedAt: t.completedAt }));
      // Per-subject scoped recall: the lessons/knowledge/notes most relevant to
      // THIS project, so a per-project judgement (health, advisor brief) is
      // grounded in accumulated wisdom about it — not generic. Bounded, best-effort.
      let relevantMemory: { kind: string; text: string }[] = [];
      try {
        const { recallSemantic, fenceUntrusted } = await import("@/core/memory");
        const goal = (it.read as { goal?: string | null }).goal ?? "";
        // Close matches only: the nearest library item is returned at ANY
        // distance, so a project about "learning" pulled a bookmarked course
        // (0.36 away) and the advisor turned it into a deadline the user never set.
        const hits = await recallSemantic(`${it.name}. ${goal}`.slice(0, 300), {
          kinds: ["memory", "knowledge", "note", "vault"],
          limit: 3,
          maxDistance: 0.3,
        });
        // recalled text is data, fenced as untrusted (AIOS-53 R7)
        relevantMemory = hits.map((h) => ({ kind: h.kind, text: fenceUntrusted(`recalled ${h.kind}`, h.text) }));
      } catch {
        // best-effort — recall must never break iteration
      }
      // A repo-focused run gets the commits with the focus. Left to a separate
      // readRepo call, local models skipped it and wrote digests from the
      // project's description (2026-11 agent eval: 2 of 7 digests, none read).
      let repo: Record<string, unknown> | undefined;
      if (cur.withRepo) {
        const log = await readRepoLog(ctx.db, it.id);
        repo = !log.attached
          ? { attached: false, note: "repo not cloned yet — no digest for this one" }
          : log.gitError
            ? { recentCommits: log.recentCommits, error: `git log failed: ${log.gitError}` }
            : {
                recentCommits: log.recentCommits || "(no commits)",
                // Counted here: the model's own date arithmetic put Ripple's
                // 66-day gap at 24 days.
                daysSinceLastCommit: ((d) => (d ? daysAgo(new Date(d)) : null))(
                  log.recentCommits.match(/^\S+ (\d{4}-\d{2}-\d{2})/)?.[1],
                ),
              };
      }
      const project = {
        ...it.read,
        openTasks,
        recentlyCompleted,
        relevantMemory,
        ...(relevantMemory.length && {
          relevantMemoryNote:
            "Background the user saved (bookmarks, notes, past memory). NOT their plans, goals, deadlines or commitments — never state one that isn't in this project's own fields or tasks.",
        }),
      };
      cur.lastFocus = { ...project, ...(repo && { repo }) };
      return {
        focused: it.name,
        project,
        ...(repo && { repo }),
        remaining: cur.items.length - cur.index,
        // "remaining: 0" alone read as "sweep done": local models skipped the
        // last project's health (2026-11 eval, 4 of 6 runs). Say the next step.
        ...(ctx.focusRequireHealth && {
          next:
            cur.index >= cur.items.length
              ? `This is the LAST project. Record projects.setHealth for '${it.name}' now, then call projects.focusNext once more to close the sweep.`
              : `Record projects.setHealth for '${it.name}', then call projects.focusNext.`,
        }),
      };
    },
  },
  {
    name: "projects.find",
    description:
      "Which project does a repo belong to? Give `path` (any folder inside it, a worktree included) or `repo` (its git address, any spelling: https, ssh, owner/name). Without either it uses the folder this session runs in. " +
      "Returns the project's name and key to use with every other tool, or `project: null` when no project has that repo — attach it with projects.setRepo.",
    input: z.object({
      path: z.string().optional().describe("Absolute folder path; subfolders and git worktrees are recognised"),
      repo: z.string().optional().describe("Git address, e.g. https://github.com/owner/name or owner/name"),
    }),
    async execute(input, { db, callerCwd }) {
      const ref = input.path ?? input.repo ?? callerCwd ?? process.env.APOS_CALLER_CWD;
      if (!ref?.trim()) return { error: "Give path or repo" };
      const found = await findProjectsByRepo(db, ref);
      if (!found.length) return { project: null, lookedFor: publicRepo(ref), hint: "No project has this repo. projects.setRepo attaches it to one; projects.list shows them all." };
      const out = await Promise.all(
        found.map(async (p) => ({ name: p.name, key: p.key ?? (await ensureProjectKey(db, p.id)), status: p.status, repo: publicRepo(p.repoUrl), matchedBy: p.matchedBy })),
      );
      // Two projects on one repo is a real case (a product and its rewrite): the caller must choose.
      return out.length === 1 ? { project: out[0] } : { project: null, ambiguous: out, hint: "Several projects share this repo; pick one by name." };
    },
  },
  {
    name: "projects.setRepo",
    description:
      "Attach a repo to a project, so projects.find recognises it, commits link to its items, and a merge can finish them. apOS copies the repo and never writes to it. A project that already has a different repo is only changed with replace: true.",
    input: z.object({
      project: z.string().describe("Project NAME or key"),
      repo: z.string().describe("A git folder on this Mac (absolute path) or an https/ssh git address without a login in it"),
      replace: z.boolean().optional().describe("Swap out the repo that is attached now"),
    }),
    async execute(input, ctx) {
      const [byKey] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.key, input.project.trim().toUpperCase()));
      const p = byKey ?? (await resolveProjectByName(ctx, input.project));
      if ("error" in p) return p;
      const repo = checkRepo(input.repo);
      if ("error" in repo) return repo;
      const [row] = await ctx.db.select({ name: projects.name, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, p.id));
      if (row?.repoUrl?.trim() === repo.url) return { unchanged: { project: row.name, repo: publicRepo(repo.url) } };
      const other = (await findProjectsByRepo(ctx.db, repo.url)).find((x) => x.id !== p.id);
      if (other) return { error: `That repo already belongs to project "${other.name}" (${other.key})` };
      if (row?.repoUrl?.trim() && !input.replace) return { error: `"${row.name}" already has a repo (${publicRepo(row.repoUrl)}). Pass replace: true to change it.` };
      await attachRepo(ctx.db, p.id, repo.url);
      return { attached: { project: row.name, repo: publicRepo(repo.url) }, note: "The worker copies it now; commits link within about 10 minutes. The first scan links recent commits and closes nothing." };
    },
  },
  {
    name: "projects.setStatus",
    description:
      "Set a project's status (active | paused | done). Identify the project by its NAME (validated) — never a raw id.",
    input: z.object({
      project: z.string().describe("Project NAME, validated server-side"),
      status: z.enum(PROJECT_STATUSES),
    }),
    async execute(input, ctx) {
      const p = await resolveProjectByName(ctx, input.project);
      if ("error" in p) return p;
      const [row] = await ctx.db
        .update(projects)
        .set({ status: input.status, updatedAt: new Date() })
        .where(eq(projects.id, p.id))
        .returning();
      return row
        ? { updated: { id: row.id, status: row.status } }
        : { error: "project not found" };
    },
  },
  {
    name: "projects.setHealth",
    description:
      "Record your judgement of the FOCUSED project's health with a one-line reason (it targets the project from projects.focusNext — you pass no id). ONE judgement per project per run — it can't be changed afterwards. Use 'blocked' only when it's waiting on someone/something OUTSIDE the project (a person, vendor, approval, decision) and name it in `waitingOn`; an open task of the project's own is not a block.",
    input: z.object({
      id: z
        .string()
        .uuid()
        .optional()
        .describe(
          "Omit in an agent run — the focused project is targeted. (Chat only: the project id.)",
        ),
      health: z.enum(PROJECT_HEALTHS),
      reason: z
        .string()
        .min(3)
        .max(120)
        .describe("One line: why this health, in plain words"),
      waitingOn: z
        .string()
        .max(80)
        .optional()
        .describe("Required for 'blocked': who or what outside the project it waits on (a person, vendor, approval, decision)"),
    }),
    async execute(input, ctx) {
      const t = boundProjectId(ctx, input.id);
      if ("error" in t) return t;
      const name = ctx.subject?.name ?? "this project";
      // One judgement per project per run. On 2026-10-01 the pulse recorded
      // ETHOS as at_risk, was refused a card for it, then re-wrote it as
      // "blocked" with an invented reason purely to get past the card guard.
      if (ctx.subjectCursor?.healthWritten?.has(t.id)) {
        return {
          skipped: true,
          reason: `Health for '${name}' is already recorded this run — it can't be changed. Call projects.focusNext.`,
        };
      }
      // "blocked" is the one health the heuristic can't check, so it must name
      // the external thing it waits on — not one of the project's own items.
      const waitingOn = input.waitingOn?.trim() ?? "";
      if (input.health === "blocked") {
        if (waitingOn.length < 3) {
          return {
            error: "'blocked' needs waitingOn: the person, vendor, approval or decision outside the project it waits on. If you can't name one, it isn't blocked — use at_risk.",
          };
        }
        if (/\b[A-Z][A-Z0-9]*-\d+\b/.test(waitingOn) || /\btasks?\b/i.test(waitingOn)) {
          return {
            error: "waitingOn names one of the project's own work items — that's work to do, not an external block. Use at_risk.",
          };
        }
      }
      const reason = input.reason.trim();
      // Deliberately does NOT touch updatedAt: the agent assessing a project is
      // not user activity, so it must not reset the stall clock.
      const [row] = await ctx.db
        .update(projects)
        .set({
          health: input.health,
          healthReason: input.health === "blocked" ? `Waiting on ${waitingOn} — ${reason}`.slice(0, 200) : reason,
          healthUpdatedAt: new Date(),
          // An agent run is a guess; chat (no agent) is the user's own call.
          healthBy: ctx.agentName ? "agent" : "user",
        })
        .where(eq(projects.id, t.id))
        .returning();
      // Mark this subject as health-written so projects.focusNext's guard lets
      // the sweep advance past it (see focusRequireHealth).
      if (row && ctx.subjectCursor) {
        (ctx.subjectCursor.healthWritten ??= new Set()).add(t.id);
      }
      return row
        ? { updated: { id: row.id, health: row.health } }
        : { error: "project not found" };
    },
  },
  {
    name: "projects.setGoal",
    description:
      "Chat only: record the project's north-star outcome (one line) exactly as the user states it. Never invent one — a goal is the user's own 'why'. Agent runs can't set it.",
    input: z.object({
      id: z
        .string()
        .uuid()
        .optional()
        .describe(
          "Omit in an agent run — the focused project is targeted. (Chat only: the project id.)",
        ),
      goal: z.string().min(3).max(160),
    }),
    async execute(input, ctx) {
      // Agent-written goals were generic paraphrases ("Enhance … through
      // continuous learning") or copied from another project — never the user's.
      if (ctx.agentName) return { error: "Not recorded: a project's goal is set by the user, not by agents." };
      const t = boundProjectId(ctx, input.id);
      if ("error" in t) return t;
      const [row] = await ctx.db
        .update(projects)
        .set({ goal: input.goal.trim() })
        .where(eq(projects.id, t.id))
        .returning();
      return row
        ? { updated: { id: row.id, goal: row.goal } }
        : { error: "project not found" };
    },
  },
  {
    name: "projects.listFiles",
    description:
      "List the files attached to a project (filename, size, and whether their text was extracted). Use before answering questions about a project's specs/docs — search.everything already covers their content by meaning, this is for a direct inventory.",
    input: z.object({
      project: z
        .string()
        .optional()
        .describe("Project NAME (validated); omit in a focused agent run to use the focused project"),
    }),
    async execute(input, ctx) {
      const pid =
        ctx.subject?.kind === "project" ? ctx.subject.id : undefined;
      let projectId = pid;
      if (!projectId) {
        const p = await resolveProjectByName(ctx, input.project);
        if ("error" in p) return p;
        projectId = p.id;
      }
      const rows = await ctx.db
        .select({
          id: projectFiles.id,
          filename: projectFiles.filename,
          sizeBytes: projectFiles.sizeBytes,
          status: projectFiles.status,
        })
        .from(projectFiles)
        .where(eq(projectFiles.projectId, projectId));
      return rows;
    },
  },
  {
    name: "projects.readRepo",
    description:
      "Read the FOCUSED project's attached code repo — recent commits + its README — so your advice is grounded in the actual code, not a guess (targets the project from projects.focusNext; you pass no id). Returns attached:false when no repo is attached or it hasn't cloned yet. If it returns an `error` field, the repo couldn't be read (a transient git failure) — that is NOT the same as an empty repo, so don't conclude 'no activity'; skip a digest for it and move on.",
    input: z.object({
      projectId: z
        .string()
        .uuid()
        .optional()
        .describe("Omit in an agent run — the focused project is read. (Chat only.)"),
    }),
    async execute(input, ctx) {
      const projectId = ctx.subject?.kind === "project" ? ctx.subject.id : input.projectId;
      if (!projectId)
        return { error: "No project focused. Call projects.focusNext first." };
      const log = await readRepoLog(ctx.db, projectId);
      if (!log.attached) return { attached: false, note: "no repo attached or not cloned yet" };
      const { dir, recentCommits, gitError } = log;
      let readme = "";
      try {
        const name = readdirSync(dir).find((n) => /^readme(\.md|\.rst|\.txt)?$/i.test(n));
        if (name) readme = readFileSync(join(dir, name), "utf8").slice(0, 4000);
      } catch {
        // no README — fine
      }
      return gitError
        ? { attached: true, recentCommits, readme, error: `git log failed: ${gitError}` }
        : { attached: true, recentCommits, readme };
    },
  },
  {
    name: "projects.setAdvisorBrief",
    description:
      "Record the chief-of-staff read for the FOCUSED project: where it actually stands (state), the single real blocker (or null if none), and one concrete recommended next move (targets the project from projects.focusNext — you pass no id). Ground every field in the project's real tasks/notes/repo — no boilerplate, no restating the goal.",
    input: z.object({
      projectId: z
        .string()
        .uuid()
        .optional()
        .describe("Omit in an agent run — the focused project is targeted. (Chat only.)"),
      state: z
        .string()
        .min(3)
        .max(600)
        .describe("2-3 sentences: where this project actually stands right now"),
      blocker: z
        .string()
        .max(400)
        .nullish()
        .describe("The one real blocker holding it up, or null if nothing is blocking"),
      recommendation: z
        .string()
        .min(3)
        .max(400)
        .describe("One concrete next move you'd make"),
    }),
    async execute(input, ctx) {
      const t = boundProjectId(ctx, input.projectId);
      if ("error" in t) return t;
      // A reworded repeat keeps its first date; one that was never acted on in
      // STALE_ADVICE_DAYS is refused — the message says to leave it and move
      // on, never "do X first" (a local model games a guard that names the fix).
      const [prev] = await ctx.db
        .select({ next: projects.advisorNext, since: projects.advisorNextSince, at: projects.advisorUpdatedAt })
        .from(projects)
        .where(eq(projects.id, t.id));
      const repeat = !!prev?.next && sameMove(prev.next, input.recommendation);
      const since = repeat ? (prev!.since ?? prev!.at ?? new Date()) : new Date();
      const age = daysAgo(since) ?? 0;
      if (repeat && ctx.agentName && age >= STALE_ADVICE_DAYS) {
        return {
          error: `Not recorded: this repeats advice first given ${age} days ago that was never acted on. Leave this project's brief as it is and call projects.focusNext.`,
        };
      }
      // Insight quality gate — reject a generic/ungrounded read so the advisor
      // rewrites it with real evidence (LOCAL judge; never blocks on infra).
      const grounded = await verifyBriefGrounded(input.state, input.recommendation);
      if (grounded === false) {
        return {
          error:
            "This read is too generic. Cite specific evidence in `state` (a named task, a number, days idle, a recent commit) and make `recommendation` a concrete move — then call setAdvisorBrief again.",
        };
      }
      const [row] = await ctx.db
        .update(projects)
        .set({
          advisorState: input.state.trim(),
          advisorBlocker: input.blocker?.trim() || null,
          advisorNext: input.recommendation.trim(),
          advisorNextSince: since,
          advisorUpdatedAt: new Date(),
        })
        .where(eq(projects.id, t.id))
        .returning();
      if (row) await sql.notify("projects_changed", t.id); // live cockpit update
      return row ? { updated: { id: row.id } } : { error: "project not found" };
    },
  },
  {
    name: "projects.recordRepoDigest",
    description:
      "Record a short 'what's moving in the code' digest for the FOCUSED project from its recent commits (2-3 sentences: themes, notable changes, momentum). Targets the project from projects.focusNext — you pass no id. Call once per project that has a code repo.",
    input: z.object({
      projectId: z
        .string()
        .uuid()
        .optional()
        .describe("Omit in an agent run — the focused project is targeted. (Chat only.)"),
      digest: z
        .string()
        .min(3)
        .max(600)
        .describe("2-3 sentences on what the recent commits actually did"),
    }),
    async execute(input, ctx) {
      const t = boundProjectId(ctx, input.projectId);
      if ("error" in t) return t;
      const [row] = await ctx.db
        .update(projects)
        .set({ repoDigest: input.digest.trim(), repoDigestAt: new Date() })
        .where(eq(projects.id, t.id))
        .returning();
      if (row) await sql.notify("projects_changed", t.id);
      return row ? { updated: { id: row.id } } : { error: "project not found" };
    },
  },
];
