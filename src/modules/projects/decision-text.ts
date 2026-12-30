/**
 * The answer as one short line: the first sentence or clause, without the
 * "(Founder …)" note agents add at the end. The full answer is a click away.
 */
export function shortAnswer(answer: string): string {
  const clean = answer.replace(/\s*\((?:Founder|Lead)[^)]*\)\.?\s*$/, "").trim();
  const first = clean.split(/(?<=[.;:])\s|, (?=and |then |for )/)[0].replace(/[.;:,]+$/, "").trim();
  return first || answer.trim();
}
