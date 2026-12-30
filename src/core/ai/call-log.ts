/**
 * One line per agent tool call from outside the app (MCP or command line):
 * which tool, how long it took, how much went in and out. Never what was in
 * it. A file on this Mac, so it costs no database call:
 * ~/.aios/logs/tool-calls.jsonl. APOS_CALL_LOG names another file, or "off".
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_BYTES = 10 * 1024 * 1024;

export type ToolCall = {
  tool: string;
  via: "mcp" | "cli" | "daemon";
  actor: string;
  ms: number;
  /** Characters of the arguments and of the reply. */
  in: number;
  out: number;
  outcome: "ok" | "error" | "usage" | "conflict" | "pending" | "partial";
};

export const callLogPath = () => process.env.APOS_CALL_LOG || join(homedir(), ".aios", "logs", "tool-calls.jsonl");

/** Never throws: a full disk must not fail the call it describes. */
export function logCall(call: ToolCall): void {
  const file = callLogPath();
  if (file === "off") return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    // The file before this one is kept, so there is always 10 MB of history.
    if (size > MAX_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...call, version: process.env.APOS_VERSION || "live" })}\n`, { mode: 0o600 });
  } catch {
    // Nothing to do: the call itself went through.
  }
}
