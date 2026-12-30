/**
 * `pnpm test:agent-calls` — what agents call apOS with: several items in one
 * read, the short and the full reply, comment + status in one call, taking the
 * next item, the project brief, misnamed fields, and the command line's
 * kept-running process (same answers and exit codes as a process per call, each
 * caller's own name and folder, nothing written twice).
 *
 * Runs only against a throwaway local database: see the top of test-feed.mts.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!/@(127\.0\.0\.1|localhost):/.test(process.env.DATABASE_URL ?? "")) {
  console.error("test:agent-calls needs DATABASE_URL to name a throwaway local database (see the top of test-feed.mts).");
  process.exit(2);
}
const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-calls-")));
const log = join(dir, "calls.jsonl");
process.env.APOS_CALL_LOG = log;
// The kept-running process this test starts keeps its socket here, not among the real ones.
const home = join(dir, "home");
mkdirSync(home);

const { db, sql } = await import("@/core/db/client");
const { getToolsByNames } = await import("@/core/ai/tool-registry");
const { getServerModules } = await import("@/modules/registry.server");

/* eslint-disable @typescript-eslint/no-explicit-any */
const tools = new Map<string, any>(getToolsByNames(getServerModules().flatMap((m) => m.aiTools.map((t) => t.name))).map((t: any) => [t.name, t]));
const refs = {};
async function as(agentName: string, name: string, raw: unknown = {}, more: object = {}): Promise<any> {
  const def = tools.get(name);
  assert.ok(def, `${name} is registered`);
  return def.execute(def.input.strict().parse(raw), { db, refs, subject: null, subjectCursor: null, agentName, notices: [], ...more } as any);
}
const call = (name: string, raw: unknown = {}) => as("zz-test", name, raw);
const short = (name: string, raw: unknown = {}) => as("zz-test", name, raw, { compact: true });

type Run = { code: number | null; out: string; err: string };
const sh = join(process.cwd(), "scripts/apos.sh");
const envFor = (more: Record<string, string>) => ({ ...process.env, HOME: home, APOS_LIVE: "1", APOS_ACTOR: "zz-cli", ...more });
function cli(args: string[], { daemon = "0", cwd = dir, input = "", env = {} as Record<string, string> } = {}): Run {
  const r = spawnSync(sh, args, { cwd, input, encoding: "utf8", env: envFor({ APOS_DAEMON: daemon, ...env }) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const cliAsync = (args: string[], env: Record<string, string> = {}, cwd = dir) =>
  new Promise<Run>((done) => {
    const c = spawn(sh, args, { cwd, env: envFor({ APOS_DAEMON: "1", ...env }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => done({ code, out, err }));
  });
/** The kept-running processes of this test: their socket paths are on their command lines. */
const daemons = () =>
  execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes("apos-daemon.mts") && l.includes(home) && !l.includes("dist/cli.mjs"))
    .map((l) => Number(l.trim().split(" ")[0]));
const logged = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const until = async (what: string, ok: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`waited ${ms} ms for ${what}`);
};

let failed = 0;
async function check(name: string, fn: () => unknown) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).stack?.split("\n").slice(0, 8).join("\n    ")}`);
  }
}

const stamp = Date.now().toString(36);
const P = `ZZ Calls ${stamp}`;
const KEY = (await call("projects.create", { name: P, description: "zz" })).created.key as string;
const add = async (title: string, more: object = {}) => (await call("tasks.create", { title, project: P, ...more })).created.identifier as string;
const status = async (ref: string) => (await call("tasks.get", { ref })).status as string;

console.log("reading items");
const long = await add("ZZ long talk", { notes: "zz notes" });
for (let i = 1; i <= 25; i++) await call("tasks.comment", { ref: long, body: `ZZ remark ${i}. ${"word ".repeat(40)}end${i}` });
const quiet = await add("ZZ quiet");

await check("tasks.get for a script: 20 events and every field, empty ones too", async () => {
  const d = await call("tasks.get", { ref: long });
  assert.equal(d.activity.length, 20);
  assert.equal(d.olderComments, undefined);
  const q = await call("tasks.get", { ref: quiet });
  for (const k of ["labels", "relations", "subItems", "attachments", "milestones"]) assert.ok(k in q && !q[k]?.length, k);
  for (const k of ["parent", "cycle", "module"]) assert.ok(k in q && q[k] === null, k);
  const [row] = (await call("tasks.list", { project: P, relations: true })).filter((r: any) => r.identifier === quiet);
  for (const k of ["labels", "blocks", "blockedBy"]) assert.deepEqual(row[k], [], k);
});
await check("tasks.get for an agent: the last 3 comments, and a line for each older one", async () => {
  const d = await short("tasks.get", { ref: long });
  const comments = d.activity.filter((a: any) => a.comment);
  assert.deepEqual(comments.map((c: any) => /end(\d+)/.exec(c.comment)?.[1]), ["23", "24", "25"]);
  assert.equal(d.olderComments.count, 22);
  assert.equal(d.olderComments.lines.length, 20);
  assert.match(d.olderComments.lines.at(-1), /^4: \d{4}-\d\d-\d\d zz-test — ZZ remark 22\./);
  assert.match(d.olderComments.note, /22 older comments.*comments: "all"/);
  assert.equal("parent" in d, false);
  const full = JSON.stringify(await call("tasks.get", { ref: long })).length;
  assert.ok(JSON.stringify(d).length < full * 0.7, `${JSON.stringify(d).length} of ${full}`);
});
await check("an older comment is one call away: by its number, or all of them", async () => {
  const has = (d: any, n: number) => d.activity.some((a: any) => a.comment?.endsWith(`end${n}`));
  assert.ok(has(await short("tasks.get", { ref: long, comments: 4 }), 22), "the number before the line reads it");
  const first = Number((await short("tasks.get", { ref: long })).olderComments.lines[0].split(":")[0]);
  assert.ok(has(await short("tasks.get", { ref: long, comments: first }), 3));
  const all = await short("tasks.get", { ref: long, comments: "all" });
  assert.ok(has(all, 1));
  assert.equal(all.olderComments, undefined);
  assert.ok(has(await call("tasks.get", { ref: long, comments: "all" }), 1), "a script can ask too");
});
await check("tasks.get refs: several at once, in order; a wrong one doesn't sink the rest", async () => {
  const r = await call("tasks.get", { refs: [quiet, `${KEY}-9999`, long] });
  assert.deepEqual(r.items.map((i: any) => i.identifier), [quiet, long]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].ref, `${KEY}-9999`);
  assert.ok((await call("tasks.get", {})).error);
  assert.ok((await call("tasks.get", { ref: quiet, refs: [long] })).error);
  const one = await call("tasks.get", { ref: long });
  assert.equal(JSON.stringify(r.items[1].activity), JSON.stringify(one.activity), "same content as one by one");
});

console.log("writing");
await check("tasks.comment with a status does both; a stale version does neither", async () => {
  const id = await add("ZZ both");
  const v = (await call("tasks.get", { ref: id })).version;
  const r = await call("tasks.comment", { ref: id, body: "zz done it", status: "review", ifVersion: v });
  assert.ok(r.commentId);
  assert.equal(r.updated.status, "review");
  const stale = await call("tasks.comment", { ref: id, body: "zz late", status: "done", ifVersion: v });
  assert.equal(stale.error, "conflict", JSON.stringify(stale));
  const staleOnly = await call("tasks.comment", { ref: id, body: "zz late", ifVersion: v });
  assert.equal(staleOnly.error, "conflict", JSON.stringify(staleOnly));
  const d = await call("tasks.get", { ref: id });
  assert.equal(d.status, "review");
  assert.deepEqual(d.activity.filter((a: any) => a.comment).map((a: any) => a.comment), ["zz done it"]);
});
await check("a comment alone leaves the state and answers as before", async () => {
  const id = await add("ZZ only");
  const before = await status(id);
  assert.deepEqual(Object.keys(await call("tasks.comment", { ref: id, body: "zz" })).sort(), ["commentId", "commented"]);
  assert.equal(await status(id), before);
});
await check("closing by comment warns about open criteria, as setStatus does", async () => {
  const id = await add("ZZ criteria", { acceptance: ["zz open one"] });
  assert.match(JSON.stringify(await call("tasks.comment", { ref: id, body: "zz", status: "done" })), /zz open one/);
});
await check("tasks.next: most urgent ready item, claimed and doing; 8 agents at once get 8 items", async () => {
  await add("ZZ low", { status: "todo", priority: "low", labels: ["zznext"] });
  const urgent = await add("ZZ urgent", { status: "todo", priority: "urgent", labels: ["zznext"] });
  const blocker = await add("ZZ blocker", { status: "backlog" });
  const stuck = await add("ZZ stuck", { status: "todo", priority: "urgent", labels: ["zznext"] });
  await call("tasks.relate", { ref: stuck, relation: "blocked_by", other: blocker });
  const got = await as("zz-a", "tasks.next", { project: P, label: "zznext" });
  assert.equal(got.claimed.identifier, urgent, JSON.stringify(got));
  assert.equal(got.item.identifier, urgent);
  assert.equal(got.item.version, got.claimed.version);
  assert.equal(await status(urgent), "doing");
  for (let i = 0; i < 9; i++) await add(`ZZ many ${i}`, { status: "todo", priority: "high", labels: ["zzmany"] });
  const many = await Promise.all(Array.from({ length: 8 }, (_, i) => as(`zz-${i}`, "tasks.next", { project: P, label: "zzmany" })));
  const ids = many.map((m) => m.claimed?.identifier);
  assert.equal(new Set(ids.filter(Boolean)).size, 8, JSON.stringify(ids));
  assert.equal((await as("zz-b", "tasks.next", { project: P, label: "zznext" })).item.title, "ZZ low");
  const none = await as("zz-c", "tasks.next", { project: P, label: "zznext" });
  assert.equal(none.claimed, null);
  assert.match(none.note, /Nothing is ready/);
  assert.notEqual(await status(stuck), "doing");
});
await check("projects.brief: counts, work under way, ready, blocked, and a cursor that works", async () => {
  const b = await call("projects.brief", { project: P });
  assert.equal(b.key, KEY);
  assert.equal(Object.values(b.counts as Record<string, number>).reduce((a, n) => a + n, 0), (await call("tasks.list", { project: P, status: "all", page: true })).total);
  assert.ok(b.inProgress.some((t: any) => t.title === "ZZ urgent" && t.heldBy === "agent:zz-a"), JSON.stringify(b.inProgress));
  assert.ok(b.blocked.some((t: any) => t.title === "ZZ stuck"));
  assert.ok(!b.ready.some((t: any) => t.title === "ZZ stuck"));
  assert.ok(JSON.stringify(b).length < 6000, `${JSON.stringify(b).length} characters`);
  const x = await add("ZZ after the brief");
  assert.match(JSON.stringify(await call("tasks.changes", { since: b.changes, project: P })), new RegExp(x));
  assert.ok((await call("projects.brief", { project: "ZZ no such project" })).error);
});

console.log("command line, a process per call");
const json = (r: Run) => (assert.equal(r.code, 0, r.err), JSON.parse(r.out));
await check("--json has every field; without it the reply is short; --json --short too", () => {
  const full = json(cli(["tasks.get", `ref=${long}`, "--json"]));
  assert.equal(full.activity.length, 20);
  assert.deepEqual(full.labels, []);
  for (const args of [["tasks.get", `ref=${long}`], ["tasks.get", `ref=${long}`, "--json", "--short"]]) {
    const s = json(cli(args));
    assert.equal(s.olderComments.count, 22);
    assert.equal("labels" in s, false);
  }
  const rows = json(cli(["tasks.list", `project=${P}`, "relations:=true", "--json"]));
  assert.ok(rows.every((r: any) => "id" in r && Array.isArray(r.blockedBy)));
  assert.ok(json(cli(["tasks.list", `project=${P}`])).every((r: any) => !("id" in r) && r.identifier));
});
await check("misnamed fields are read and said so on stderr, in batches too", async () => {
  const a = cli(["tasks.comment", `identifier=${quiet}`, "text=zz by another name"]);
  assert.equal(a.code, 0, a.err);
  assert.match(a.err, /`text` as `body`/);
  const b = cli(["tasks.createMany", `defaults:=${JSON.stringify({ project: P })}`, `items:=${JSON.stringify([{ name: "ZZ alias in a batch", description: "zz" }])}`]);
  assert.equal(b.code, 0, b.err);
  assert.ok((await call("tasks.list", { project: P })).some((t: any) => t.title === "ZZ alias in a batch"));
  assert.equal(cli(["tasks.comment", `ref=${quiet}`, "body=a", "text=b"]).code, 2, "both given: not a guess");
  assert.equal(cli(["tasks.comment", `ref=${quiet}`, "bodyy=a"]).code, 2);
});

console.log("command line, the kept-running process");
const note = join(dir, "note.md");
writeFileSync(note, "zz from a file\n");
const [on, off] = [{ daemon: "1" }, { daemon: "0" }];
const hide = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/"until":"[^"]+"/g, '"until"');
await check("a cold start by 9 callers at once makes one process, and all are answered", async () => {
  const rs = await Promise.all(Array.from({ length: 9 }, () => cliAsync(["tasks.get", `ref=${quiet}`, "--json"])));
  for (const r of rs) assert.equal(json(r).identifier, quiet);
  assert.equal(daemons().length, 1);
  assert.equal(logged().filter((l) => l.via === "daemon").length, 9);
});
await check("same stdout, stderr and exit code as a process per call", () => {
  const gate = ["tasks.delete", `ref=${quiet}`];
  const cases: { args: string[]; code: number; input?: string }[] = [
    { args: [], code: 2 },
    { args: ["--help"], code: 0 },
    { args: ["tasks.get", `ref=${long}`, "--json"], code: 0 },
    { args: ["tasks.get", `ref=${long}`], code: 0 },
    { args: ["tasks.get", `ref=${KEY}-9999`], code: 1 },
    { args: ["tasks.get", `refs:=${JSON.stringify([quiet, `${KEY}-9999`])}`], code: 0 },
    { args: ["no.such"], code: 2 },
    { args: ["tasks.get", "nope=1"], code: 2 },
    { args: ["tasks.get", "ref"], code: 2 },
    { args: ["tasks.comment", `ref=${quiet}`, "body=@note.md"], code: 0 },
    { args: ["tasks.comment", `ref=${quiet}`, "body=@missing.md"], code: 2 },
    { args: ["tasks.comment", `ref=${quiet}`, "body=@-"], code: 0, input: "zz from stdin ✓\n" },
    { args: ["tasks.comment", `ref=${quiet}`, "body=@-"], code: 2 },
    { args: ["tasks.comment", `ref=${quiet}`, "body=@@at"], code: 0 },
    { args: ["tasks.setStatus", `ref=${quiet}`, "status=doing", "ifVersion=1"], code: 3 },
    { args: gate, code: 4 },
    { args: ["tasks.createMany", `items:=${JSON.stringify([{ title: "ZZ ok", project: P }, { title: "ZZ no", project: P, feature: "zz none" }])}`], code: 5 },
  ];
  // A write bumps the version; put the item past 1 so the stale case is stale for both.
  cli(["tasks.update", `ref=${quiet}`, "priority=high"]);
  for (const { args, code, input } of cases) {
    const [a, b] = [cli(args, { ...on, input }), cli(args, { ...off, input })];
    const same = (r: Run) => ({ ...r, out: hide(r.out).replaceAll(new RegExp(`${KEY}-\\d+`, "g"), "<item>"), err: hide(r.err) });
    assert.deepEqual(same(a), same(b), args.join(" "));
    assert.equal(a.code, code, `${args.join(" ")}: ${a.err}`);
  }
  assert.equal(daemons().length, 1, "all by one process");
});
await check("the text that arrives is the text that was sent", async () => {
  const said = (await call("tasks.get", { ref: quiet, comments: "all" })).activity.filter((a: any) => a.comment).map((a: any) => a.comment);
  for (const t of ["zz from a file", "zz from stdin ✓", "@at"]) assert.equal(said.filter((s: string) => s === t).length, 2, JSON.stringify(t));
  const big = `zz ${"אבג ✓ ".repeat(40_000)}end`;
  writeFileSync(join(dir, "big.md"), big);
  assert.equal(cli(["tasks.comment", `ref=${quiet}`, "body=@big.md"], on).code, 0);
  assert.ok(json(cli(["tasks.get", `ref=${quiet}`, "--json"], on)).activity.some((a: any) => a.comment === big), "a long text, both ways");
});
await check("every call has its own name and folder", async () => {
  const ids = await Promise.all([1, 2, 3, 4].map((n) => cliAsync(["tasks.comment", `ref=${quiet}`, `body=zz name ${n}`], { APOS_ACTOR: `zz-agent-${n}` })));
  assert.ok(ids.every((r) => r.code === 0));
  const by = (await call("tasks.get", { ref: quiet, comments: "all" })).activity.filter((a: any) => /^zz name \d$/.test(a.comment ?? ""));
  for (const c of by) assert.match(c.by, new RegExp(`zz-agent-${c.comment.at(-1)}(:apos-cli)?#`), c.by);
  assert.equal(new Set(by.map((c: any) => c.by)).size, 4, "four names");
  const repos = ["one", "two"].map((n) => join(dir, n));
  for (const r of repos) {
    mkdirSync(join(r, "sub"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: r });
    await call("projects.create", { name: `${P} ${r.split("/").pop()}`, repo: r });
  }
  const found = await Promise.all(repos.map((r) => cliAsync(["projects.find", "--json"], {}, join(r, "sub"))));
  assert.deepEqual(found.map((f) => json(f).project?.name), [`${P} one`, `${P} two`]);
});
await check("a claim made by one command is the caller's in the next, and nobody else's", async () => {
  const { created } = await call("tasks.create", { title: "zz claimed from the command line", project: P });
  const ref = `ref=${created.identifier}`;
  const me = { APOS_ACTOR: "zz-lead", APOS_SESSION: "zz-one" };
  for (const daemon of ["0", "1"]) {
    const run = (tool: string, env: Record<string, string>) => cli([tool, ref, "--json"], { daemon, env });
    assert.equal(json(run("tasks.claim", me)).claimed.identifier, created.identifier);
    assert.equal(run("tasks.claim", me).code, 0, "claiming again extends it");
    for (const other of [{ ...me, APOS_SESSION: "zz-two" }, { ...me, APOS_ACTOR: "zz-other" }])
      for (const tool of ["tasks.claim", "tasks.release"]) assert.notEqual(run(tool, other).code, 0, `${tool} by ${JSON.stringify(other)}`);
    assert.equal(json(run("tasks.release", me)).released.identifier, created.identifier);
    // Outside an agent session the actor's name is enough.
    const script = { APOS_ACTOR: "zz-script", APOS_SESSION: "", CLAUDE_CODE_SESSION_ID: "" };
    assert.equal(run("tasks.claim", script).code, 0);
    assert.equal(run("tasks.release", script).code, 0);
  }
});
await check("a call that uses files runs as the caller, not through the process", () => {
  const n = () => logged().filter((l) => l.via === "daemon").length;
  const before = n();
  for (const args of [
    ["tasks.attach", `ref=${quiet}`, `path=${note}`],
    ["tasks.comment", `ref=${quiet}`, "body=zz with a file", `attachments:=${JSON.stringify([{ path: note }])}`],
    ["tasks.comment", `ref=${quiet}`, "body=@-", `attachments:=${JSON.stringify([{ path: note }])}`],
  ]) {
    const r = cli(args, { ...on, input: "zz piped once" });
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(n(), before);
  assert.equal(logged().at(-1).via, "cli");
});
await check("only this user can reach it", () => {
  const run = join(home, ".aios/run");
  assert.equal(statSync(run).mode & 0o777, 0o700);
  const socks = readdirSync(run);
  assert.equal(socks.length, 1, socks.join(" "));
  assert.equal(statSync(join(run, socks[0])).mode & 0o777, 0o600);
});
await check("other settings get another process; an idle one leaves and takes its socket along", async () => {
  const [first] = daemons();
  assert.equal(cli(["projects.list"], { ...on, env: { APOS_DAEMON_IDLE_MS: "600" } }).code, 0);
  assert.equal(daemons().length, 2);
  await until("the idle one to leave", () => daemons().length === 1);
  assert.deepEqual(daemons(), [first]);
  assert.equal(readdirSync(join(home, ".aios/run")).length, 1);
});
await check("killed while idle: the next call starts a new one", () => {
  const [old] = daemons();
  process.kill(old, "SIGKILL");
  assert.equal(cli(["projects.list"], on).code, 0);
  assert.notEqual(daemons()[0], old);
  assert.equal(daemons().length, 1);
});
await check("killed during a write: the caller is told, and the call isn't sent again", async () => {
  const id = await add("ZZ held");
  const hold = await sql.reserve();
  await hold`begin`;
  await hold`select 1 from tasks where number = ${Number(id.split("-")[1])} for update`;
  let r: Run;
  try {
    const pending = cliAsync(["tasks.setStatus", `ref=${id}`, "status=doing"]);
    await new Promise((r) => setTimeout(r, 1500));
    process.kill(daemons()[0], "SIGKILL");
    r = await pending;
  } finally {
    await hold`rollback`;
    hold.release();
  }
  assert.equal(r.code, 1);
  assert.match(r.err, /stopped before it answered.*check before you send it again/);
  assert.equal(logged().filter((l) => l.tool === "tasks.setStatus" && l.via === "cli" && l.at > new Date(Date.now() - 4000).toISOString()).length, 0);
});
await check("told to stop during a call: finishes it first", async () => {
  assert.equal(cli(["projects.list"], on).code, 0);
  const [pid] = daemons();
  const id = await add("ZZ last");
  const hold = await sql.reserve();
  await hold`begin`;
  await hold`select 1 from tasks where number = ${Number(id.split("-")[1])} for update`;
  let pending: Promise<Run>;
  try {
    pending = cliAsync(["tasks.setStatus", `ref=${id}`, "status=doing"]);
    await new Promise((r) => setTimeout(r, 1000));
    process.kill(pid, "SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await hold`rollback`;
    hold.release();
  }
  const r = await pending;
  assert.equal(r.code, 0, r.err);
  assert.equal(await status(id), "doing");
  await until("it to leave", () => !daemons().includes(pid));
});
await check("no socket possible: the call runs in its own process", () => {
  const h = join(dir, "home2");
  mkdirSync(join(h, ".aios"), { recursive: true });
  writeFileSync(join(h, ".aios/run"), "not a folder");
  const r = cli(["tasks.get", `ref=${quiet}`], { ...on, env: { HOME: h } });
  assert.equal(r.code, 0, r.err);
  assert.equal(logged().at(-1).via, "cli");
});
await check("the log has the size and time of every call, and nothing of what was in it", () => {
  const rows = logged();
  assert.deepEqual(Object.keys(rows[0]).sort(), ["actor", "at", "in", "ms", "out", "outcome", "tool", "version", "via"]);
  assert.doesNotMatch(readFileSync(log, "utf8"), /zz from|remark|ZZ /);
  assert.equal(statSync(log).mode & 0o777, 0o600);
});

for (const pid of daemons()) process.kill(pid, "SIGTERM");
await until("the processes to leave", () => !daemons().length).catch(() => failed++);
rmSync(dir, { recursive: true, force: true });
await sql.end();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
