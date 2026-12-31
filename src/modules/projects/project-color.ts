/**
 * A project's colour, the same on its card, its timeline row and every dot.
 * The saved column wins; without one a few projects have a default and the
 * rest stay gray. The saved hex only names the colour: what shows is a soft
 * version of it with some of the theme's own accent mixed in, so the set
 * changes with the theme.
 */

type Swatch = { name: string; id: string; soft: string };

export const PROJECT_COLORS: readonly Swatch[] = [
  { name: "Purple", id: "#6a4ce2", soft: "oklch(0.66 0.125 302)" },
  { name: "Mint", id: "#00b894", soft: "oklch(0.84 0.085 172)" },
  { name: "Blue", id: "#257de0", soft: "oklch(0.74 0.095 236)" },
  { name: "Amber", id: "#f2a600", soft: "oklch(0.84 0.105 82)" },
  { name: "Green", id: "#008a17", soft: "oklch(0.68 0.095 143)" },
  { name: "Pink", id: "#ee7fac", soft: "oklch(0.75 0.1 2)" },
];

/** By project key; the colours the user approved on 2026-12-30. */
const DEFAULTS: Record<string, string> = {
  APM: "#6a4ce2",
  AI: "#00b894",
  UNF: "#257de0",
  UNC: "#f2a600",
  DOM: "#008a17",
  AIOS: "#ee7fac",
};

export type Colored = { key: string | null; color?: string | null };

const swatchOf = (p: Colored): Swatch | undefined => {
  const hex = p.color ?? DEFAULTS[p.key ?? ""];
  return PROJECT_COLORS.find((s) => s.id === hex);
};

export const isProjectColor = (hex: string) => PROJECT_COLORS.some((s) => s.id === hex);

export const hasProjectColor = (p: Colored) => !!swatchOf(p);

/** CSS colour of a swatch in the current theme. */
export const swatchColor = (s: Swatch) => `color-mix(in oklab, ${s.soft} 86%, var(--project-tint))`;

/** CSS colour that follows the theme; gray without one. */
export const projectColor = (p: Colored) => {
  const s = swatchOf(p);
  return s ? swatchColor(s) : "color-mix(in oklab, var(--color-ink-dim) 55%, var(--color-panel))";
};

/** Text that reads on the solid colour: every soft colour is light, in dark themes too. */
export const projectInk = (p: Colored) => (swatchOf(p) ? "#17181c" : "var(--color-ink)");
