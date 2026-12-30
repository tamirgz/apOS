/**
 * Field names agents keep getting wrong. A strict schema refuses them, which
 * costs a second call; about 120 of the refused calls in the 2026-12-30 review
 * were one of these. A name is only read as another when the tool has no field
 * of that name, has the other one, and wasn't given it too.
 */
import type { ZodType } from "zod";

const ALIASES: Record<string, string[]> = {
  text: ["body"],
  comment: ["body"],
  content: ["body"],
  date: ["decidedAt"],
  when: ["decidedAt"],
  module: ["feature"],
  feature: ["module"],
  name: ["title", "milestone"],
  state: ["status"],
  description: ["notes"],
  identifier: ["ref"],
  id: ["ref"],
};

type Def = { type: string; innerType?: ZodType; element?: ZodType; shape?: Record<string, ZodType> };
/** The schema under optional / default / nullable wrappers. */
function unwrap(s: ZodType | undefined): Def | null {
  let d = s && (s as unknown as { def: Def }).def;
  while (d?.innerType) d = (d.innerType as unknown as { def: Def }).def;
  return d ?? null;
}

/** The field meant by `given`, or null when the tool has no such field to mean. */
export function aliasFor(given: string, shape: Record<string, unknown>, taken: (field: string) => boolean): string | null {
  if (Object.hasOwn(shape, given) || !Object.hasOwn(ALIASES, given)) return null;
  const to = ALIASES[given].find((f) => Object.hasOwn(shape, f));
  return to && !taken(to) ? to : null;
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `value` with misnamed fields renamed, also inside lists and objects (a batch's `items`). `read` collects what was renamed. */
export function renameFields(schema: ZodType, value: unknown, read: Set<string>): unknown {
  const d = unwrap(schema);
  if (d?.type === "array" && Array.isArray(value)) return value.map((v) => renameFields(d.element!, v, read));
  if (d?.type !== "object" || !d.shape || !plain(value)) return value;
  const shape = d.shape;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const to = aliasFor(k, shape, (f) => f in value || f in out);
    if (to) read.add(`\`${k}\` as \`${to}\``);
    const field = to ?? k;
    out[field] = Object.hasOwn(shape, field) ? renameFields(shape[field], v, read) : v;
  }
  return out;
}

export const aliasNote = (read: Set<string>) => (read.size ? `Read ${[...read].join(", ")}: that is the field's name here.` : null);
