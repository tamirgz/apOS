/**
 * Does the apOS MCP server start and answer? `tsx scripts/check-mcp.mts <launcher>`
 *
 * release-tools.sh asks this of a new release before any agent gets it: the
 * server must start, list its tools, and read work items — which fails when the
 * code expects a column the database doesn't have. Read-only.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const command = process.argv[2] ?? "scripts/apos-mcp.sh";
const fail = (why: string) => {
  console.error(`apOS MCP check failed: ${why}`);
  process.exit(1);
};
setTimeout(() => fail("no answer within 60 seconds"), 60_000).unref();

const client = new Client({ name: "apos-release-check", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command, env: { ...process.env, APOS_ACTOR: "release-check", APOS_CALL_LOG: "off" } as Record<string, string> }));
  const { tools } = await client.listTools();
  if (tools.length < 20) fail(`only ${tools.length} tools`);
  for (const [name, args] of [
    ["projects.list", {}],
    ["tasks.list", { limit: 1 }],
    ["tasks.changes", { limit: 1 }],
  ] as const) {
    const tool = tools.find((t) => t.name.replace(/__/g, ".") === name)?.name;
    if (!tool) fail(`no tool ${name}`);
    const r = await client.callTool({ name: tool!, arguments: args });
    if (r.isError) fail(`${name}: ${JSON.stringify(r.content).slice(0, 300)}`);
  }
  console.log(`${client.getServerVersion()?.version}: ${tools.length} tools`);
  await client.close();
  process.exit(0);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
