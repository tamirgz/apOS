import { listProjectDecisions } from "@/modules/projects/docs-actions";

/** A project's decisions for its Decisions tab: fetched when needed, not sent with every page load. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // A non-uuid segment would otherwise become a Postgres cast error → 500.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return new Response("not found", { status: 404 });
  return Response.json(await listProjectDecisions(id), { headers: { "Cache-Control": "private, no-store" } });
}
