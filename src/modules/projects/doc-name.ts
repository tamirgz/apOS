/**
 * What to call a doc on screen. Agents often leave the title equal to the key
 * ("perf-review-lead-week"); the doc's own first heading says it in words.
 */
export function docName(key: string, title: string, heading: string | null): string {
  if (title.trim() && title.trim() !== key) return title.trim();
  const words = (heading ?? "")
    .replace(/\s*\([^)]*\)?\s*$/, "")
    .replace(/:\s*\d{4}-.*$/, "")
    .trim();
  return !words || /^Stamp\b/.test(words) ? key.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) : words;
}
