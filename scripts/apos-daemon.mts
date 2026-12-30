/**
 * The command line's kept-running process. Loading the app takes ~2.5 s of a
 * 4 s call, and a team of agents makes thousands of calls, so one process stays
 * up and answers them. Nobody starts it by hand: apos-client.mjs does, on the
 * first call, and falls back to a process per call whenever it can't be used.
 *
 * - One per version of the code and set of settings: both are in the socket's
 *   name, so a new release or an edited .env.local gets a new process and the
 *   old one goes idle and leaves.
 * - It listens on a socket file in a folder only this user can open. No port.
 * - Every call brings its own arguments, folder, actor and session, and gets its own
 *   session, exactly as if it ran alone.
 * - It exits after 10 idle minutes (APOS_DAEMON_IDLE_MS).
 *
 * One connection per call, a JSON line each way:
 *   ← {"ready":true}                      nothing has been asked yet
 *   → {"argv":[…],"actor":…,"session":…,"callerCwd":…,"texts":{…}}
 *   ← {"started":true} | {"refused":why}  refused: nothing ran, run it yourself
 *   ← {"out":…,"err":…,"code":…}
 */
const quiet = () => {};
console.log = console.info = console.debug = console.warn = console.error = quiet;

// A few calls at a time share a few connections: each open one counts against
// the pooler's 40 slots, and nine callers used to open two each. One more
// connection than calls, so a call that holds a transaction and reads outside
// it is never stuck behind others doing the same.
const AT_ONCE = 5;
process.env.AIOS_PG_POOL_MAX = String(AT_ONCE + 1);
process.env.AIOS_PG_IDLE_TIMEOUT = "30";

const { createServer } = await import("node:net");
const { rmSync } = await import("node:fs");
const { createInterface } = await import("node:readline");
const { runCli, touchesFiles } = await import("@/core/ai/cli-run");
const { sql } = await import("@/core/db/client");
type Socket = import("node:net").Socket;
type Ask = { argv: string[]; actor: string; session?: string; callerCwd?: string; texts: Record<string, { text?: string; error?: string }> };

const path = process.argv[2];
const idleMs = Number(process.env.APOS_DAEMON_IDLE_MS) || 10 * 60_000;

let running = 0;
let open = 0;
const waiting: (() => void)[] = [];
async function turn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
  try {
    return await work();
  } finally {
    // Hand the place to the next in line, or free it.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Resolves once the line is handed to the system: the caller can read it even if this process dies next. */
const say = (s: Socket, line: object) => new Promise<void>((ok, no) => s.write(`${JSON.stringify(line)}\n`, (e) => (e ? no(e) : ok())));

async function answer(s: Socket, line: string) {
  const ask = JSON.parse(line) as Ask;
  if (touchesFiles(ask.argv)) return say(s, { refused: "it uses files on this Mac" });
  const text = (key: string) => {
    const t = ask.texts[key];
    if (t?.text === undefined) throw new Error(t?.error ?? `can't read ${key}`);
    return t.text;
  };
  await turn(async () => {
    // Before anything runs: a caller that never sees this line may safely run the call itself.
    await say(s, { started: true });
    const r = await runCli({ argv: ask.argv, actor: ask.actor, session: ask.session, callerCwd: ask.callerCwd, stdin: () => text("-"), file: text, via: "daemon" });
    await say(s, r);
  });
}

let idle: NodeJS.Timeout;
const rest = () => {
  clearTimeout(idle);
  if (!open) idle = setTimeout(leave, idleMs);
};
/** Take no new calls, finish the ones that are open, exit. */
function leave() {
  server.close(async () => {
    await sql.end({ timeout: 2 }).catch(quiet);
    process.exit(0);
  });
}

const server = createServer((s) => {
  open++;
  clearTimeout(idle);
  s.on("error", quiet);
  s.on("close", () => {
    open--;
    rest();
  });
  createInterface({ input: s }).once("line", (line) => {
    answer(s, line)
      .catch(quiet)
      .finally(() => s.end());
  });
  say(s, { ready: true }).catch(quiet);
});

// A crash would leave the callers it was serving to report it; don't limp on.
process.on("uncaughtException", () => process.exit(1));
process.on("unhandledRejection", () => process.exit(1));
process.on("SIGTERM", leave);

process.umask(0o177);
// The caller that starts this holds the start lock and found nobody listening,
// so a file here is what a killed process left.
rmSync(path, { force: true });
server.listen(path, rest);
process.umask(0o077);
// The first call shouldn't pay for the connection.
void sql`select 1`.catch(quiet);
export {};
