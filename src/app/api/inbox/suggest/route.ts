import { resolveRoute } from "@/core/ai/routing";
import { db } from "@/core/db/client";
import { dumpProjects } from "@/modules/inbox/core";
import { MAX_ROWS, readSuggestions } from "@/modules/inbox/split";

/**
 * Kind and project for the rows of a sorted dump, from the triage model. A route
 * and not a server action: actions run one at a time, so a slow model would hold
 * up "Create". Never fails loudly, since the rows are complete without it.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { titles?: unknown } | null;
  const titles = Array.isArray(body?.titles) ? body.titles.filter((t): t is string => typeof t === "string").slice(0, MAX_ROWS) : [];
  if (!titles.length) return Response.json({ rows: {} });
  try {
    const list = await dumpProjects();
    const route = await resolveRoute("inbox.triage");
    let text = "";
    for await (const event of route.provider.run({
      system: [
        "You sort a brain dump. For every numbered line, decide its kind and its project.",
        "kind: task = something to do; idea = a concept to explore, not yet a to-do; note = information to keep.",
        "project: the number of the project the line is clearly about, or 0 when it isn't clear. Most lines are 0. Never guess.",
        "Answer with one line per input line and nothing else, as: line|kind|project",
        "Example: 1|task|0",
        "",
        "Projects:",
        ...list.map((p, i) => `${i + 1}. ${p.name}${p.key ? ` (${p.key})` : ""}`),
      ].join("\n"),
      messages: [{ role: "user", content: titles.map((t, i) => `${i + 1}. ${t.slice(0, 300)}`).join("\n") }],
      tools: [],
      toolCtx: { db },
      track: { source: "app", label: "sort brain dump" },
      model: route.model,
      maxTurns: 1,
      reasoning: "none",
      temperature: 0,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(45_000)]),
    })) {
      if (event.type === "done") text = event.text;
      if (event.type === "error") throw new Error(event.message);
    }
    return Response.json({ rows: readSuggestions(text, titles.length, list) });
  } catch (e) {
    console.warn("[inbox] sort suggestions failed:", e instanceof Error ? e.message : e);
    return Response.json({ rows: {}, failed: true });
  }
}
