/**
 * What scripts/apos.sh runs: hands the call to the kept-running process
 * (apos-daemon.mts), starting it when needed, and prints its answer. Plain
 * JavaScript without imports from the app, so it starts in ~50 ms.
 *
 * Whenever that process can't be used, the call runs in a process of its own
 * (apos-cli.mts), as it always did. That is only done while the call has
 * certainly not begun: once it has, it is never sent twice.
 *
 * From apos.sh: APOS_ROOT (the code to run) and APOS_REPO (the checkout whose
 * .env.local holds the settings).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readArgFile, readStdin } from "./apos-args.mjs";

const argv = process.argv.slice(2);
const root = process.env.APOS_ROOT ?? "";
const repo = process.env.APOS_REPO ?? "";
const envFile = join(repo, ".env.local");
const START_MS = 20_000;

/** node's arguments for one of the app's scripts, as apos-launch.sh's run_tool. */
const tsx = (/** @type {string} */ script, /** @type {string[]} */ args) => [
  join(root, "node_modules/tsx/dist/cli.mjs"),
  "--tsconfig",
  join(root, "tsconfig.json"),
  ...(statSync(envFile, { throwIfNoEntry: false }) ? [`--env-file=${envFile}`] : []),
  join(root, "scripts", script),
  ...args,
];

/** What `field=@…` names, read here: the caller's folder, files and rights. @type {Record<string, {text?: string, error?: string}>} */
const texts = {};
function readTexts() {
  for (const a of argv) {
    const path = /^[A-Za-z_]\w*=@(?!@)([\s\S]+)$/.exec(a)?.[1];
    if (path === undefined || path in texts) continue;
    try {
      texts[path] = { text: path === "-" ? readStdin() : readArgFile(path) };
    } catch (e) {
      texts[path] = { error: /** @type {Error} */ (e).message };
    }
  }
}

function runAlone() {
  // stdin may have been read already; the new process gets the same text.
  const piped = texts["-"]?.text;
  const r = spawnSync(process.execPath, tsx("apos-cli.mts", argv), { stdio: [piped === undefined ? "inherit" : "pipe", "inherit", "inherit"], input: piped });
  process.exit(r.status ?? 1);
}

/** The settings a call depends on. A process started under other ones must not answer it. */
const setting = (/** @type {string} */ k) => /^(HOME|TZ|NODE_ENV|NODE_EXTRA_CA_CERTS|DATABASE_URL|PG[A-Z]+|(AIOS|APP|APOS)_\w+|\w+_(BASE_URL|MODEL))$/.test(k) && !["APOS_ACTOR", "APOS_SESSION", "APOS_CALLER_CWD", "APOS_DAEMON"].includes(k);
const settings = Object.fromEntries(Object.entries(process.env).filter(([k]) => setting(k)).sort());

function socketPath() {
  const dir = join(homedir(), ".aios", "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  if (st.uid !== process.getuid?.() || st.mode & 0o077) throw new Error(`${dir} is open to other users`);
  const f = statSync(envFile, { throwIfNoEntry: false });
  const id = createHash("sha256").update(JSON.stringify([root, settings, f?.mtimeMs, f?.size])).digest("hex").slice(0, 16);
  return join(dir, `apos-${id}.sock`);
}

/** A connection that has said it is ready, or null. */
const reach = (/** @type {string} */ path) =>
  new Promise((/** @type {(v: {s: import("node:net").Socket, lines: AsyncIterator<string>} | null) => void} */ done) => {
    const s = connect(path);
    const late = setTimeout(() => (s.destroy(), done(null)), 3000);
    const settle = (/** @type {any} */ v) => (clearTimeout(late), done(v));
    s.on("error", () => settle(null));
    s.on("connect", async () => {
      const lines = createInterface({ input: s })[Symbol.asyncIterator]();
      const hello = await lines.next().catch(() => ({ done: true }));
      settle(hello.done ? null : { s, lines });
    });
  });

/** Start the process, or wait for the caller that is starting it. */
async function start(/** @type {string} */ path) {
  const lock = `${path}.lock`;
  const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (age > START_MS) rmSync(lock, { force: true }); // its owner was killed
  let mine = false;
  try {
    closeSync(openSync(lock, "wx", 0o600));
    mine = true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
  }
  let gone = false;
  try {
    if (mine) {
      // Someone may have finished starting it between our try and the lock.
      const there = await reach(path);
      if (there) return there;
      const env = { ...settings, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG };
      const child = spawn(process.execPath, tsx("apos-daemon.mts", [path]), { detached: true, stdio: "ignore", cwd: root, env });
      child.on("error", () => (gone = true));
      child.on("exit", () => (gone = true));
      child.unref();
    }
    for (const until = Date.now() + START_MS; Date.now() < until && !gone; ) {
      await new Promise((r) => setTimeout(r, 40));
      const there = statSync(path, { throwIfNoEntry: false }) && (await reach(path));
      if (there) return there;
      if (!mine && !statSync(lock, { throwIfNoEntry: false })) return await reach(path);
    }
    return null;
  } finally {
    if (mine) rmSync(lock, { force: true });
  }
}

let link = null;
try {
  const path = socketPath();
  link = (await reach(path)) ?? (await start(path));
} catch {
  // Can't use a socket here (a sandbox, a full disk): run alone.
}
if (!link) runAlone();
else {
  const { s, lines } = link;
  readTexts();
  s.write(`${JSON.stringify({ argv, actor: process.env.APOS_ACTOR ?? "", session: process.env.APOS_SESSION || process.env.CLAUDE_CODE_SESSION_ID, callerCwd: process.env.APOS_CALLER_CWD, texts })}\n`);
  const next = async () => {
    const l = await lines.next().catch(() => ({ done: true, value: "" }));
    return l.done ? null : JSON.parse(l.value);
  };
  const begun = await next();
  if (!begun?.started) runAlone();
  const r = (await next()) ?? { out: "", err: "error: the apOS process stopped before it answered. The call may have been written: check before you send it again\n", code: 1 };
  process.stderr.write(r.err);
  // A pipe takes a long answer in parts: leave only once it has all of it.
  process.exitCode = r.code;
  process.stdout.write(r.out, () => process.exit(r.code));
}
