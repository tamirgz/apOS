/**
 * apOS work tracker as a command for scripts — one tool call per run, no model
 * in the loop. The same tools as the MCP server (apos-mcp.mts), run through
 * the same invokeTool path, so validation, activity history, links and
 * approval parking are identical. It talks to the database directly with the
 * credentials in .env.local (the same ones the MCP launcher reads); there is no
 * port and no token to pass, and nothing secret is ever printed.
 *
 *   scripts/apos.sh <tool> [field=value ...] [--json] [--short]
 *
 *   field=value    a string, or a number / boolean / list when the tool's field is one
 *   field=@path    a regular file's contents, verbatim (no trimming, newlines kept);
 *                  a pipe or device is refused — use field=@- for piped input
 *   field=@-       stdin, verbatim (at most one field)
 *   field=@@text   a literal string that starts with "@"
 *   field:=json    a raw JSON value
 *
 *   scripts/apos.sh tasks.comment ref=ES-126 body=@note.md
 *   scripts/apos.sh docs.patchSection project=ES key=lead-resume heading="Next steps" body=@- expectedVersion=7 < next.md
 *   scripts/apos.sh decisions.record project=ES question=@q.txt answer=Yes source=founder-doc:42
 *
 * Success: exit 0, one line on stdout —
 *   tasks.comment → the comment id; docs.put / docs.patchSection → the new
 *   version; decisions.record → "D<n>" (also when `source` was already
 *   recorded); any other tool → its result as one line of JSON.
 *   --json prints the whole result as JSON instead, every field present, empty
 *   ones too. Without it, or with --short beside it, a list or an item is the
 *   short one agents read: no empty fields, older comments as one line each.
 *   JSON output carries no
 *   session refs (t1, m2…: they die with the run) and leads each work item
 *   with its lasting identifier (KEY-N).
 * Failure: nothing on stdout (except 4 and 5), one line "<kind>: <reason>" on stderr —
 *   1 error     the tool refused (unknown item or project, invalid body…)
 *   2 usage     unknown tool or field, a value that doesn't fit the field
 *   3 conflict  expectedVersion / ifVersion is stale; nothing was written
 *   4 pending   an approval-tier tool was queued for the user; stdout has the approval id
 *   5 partial   a batch (tasks.createMany / updateMany) ran, but some or all of
 *               its entries failed; stdout has the whole result, as on success.
 *               The entries that worked are written: don't send them again
 *
 *   APOS_ACTOR=ethos-sec   prefix for who the activity log credits ("ethos-sec:apos-cli#3f9a1c")
 *   APOS_SESSION=lane-2    whose claims these are: commands with the same APOS_ACTOR and
 *                          APOS_SESSION hold, extend and release the same claims. Defaults
 *                          to the Claude Code session; outside one, APOS_ACTOR alone decides.
 *   APOS_DAEMON=0          always run in a process of its own (see apos-client.mjs)
 *   APOS_DEBUG=1           also print the app's own logs to stderr (silenced by default)
 */

// stdout and stderr carry exactly one line each: silence every stray app log
// BEFORE any app module loads (dynamic imports below, so this runs first).
// APOS_DEBUG=1 sends them to stderr instead.
const stray = process.env.APOS_DEBUG === "1" ? (...a: unknown[]) => process.stderr.write(`${a.join(" ")}\n`) : () => {};
console.log = console.info = console.debug = console.warn = console.error = stray;

// One call per process: 2 connections are plenty. Set, not defaulted — the
// launcher's --env-file=.env.local loads the web server's pool size (6), and
// every connection counts against the pooler's 40 shared slots.
process.env.AIOS_PG_POOL_MAX = process.env.AIOS_CLI_PG_POOL_MAX || "2";

const { runCli } = await import("@/core/ai/cli-run");
const { sql } = await import("@/core/db/client");
const { readStdin, readArgFile } = await import("./apos-args.mjs");

const r = await runCli({
  argv: process.argv.slice(2),
  actor: process.env.APOS_ACTOR ?? "",
  session: process.env.APOS_SESSION || process.env.CLAUDE_CODE_SESSION_ID,
  callerCwd: process.env.APOS_CALLER_CWD,
  stdin: readStdin,
  file: readArgFile,
  via: "cli",
});
process.stdout.write(r.out);
process.stderr.write(r.err);
await sql.end({ timeout: 2 }).catch(() => {});
process.exit(r.code);
