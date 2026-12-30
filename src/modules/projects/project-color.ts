/**
 * A project's colour, the same on its card, its timeline row and every dot.
 * The saved column wins; without one a few projects have a default and the
 * rest stay gray. Each colour has a step for the dark themes, checked against
 * the dark panel for contrast and for telling them apart when colour-blind.
 */

type Swatch = { name: string; light: string; dark: string; ink: string };

export const PROJECT_COLORS: readonly Swatch[] = [
  { name: "Purple", light: "#6a4ce2", dark: "#6a4ce2", ink: "#ffffff" },
  { name: "Mint", light: "#00b894", dark: "#00b894", ink: "#17181c" },
  { name: "Blue", light: "#257de0", dark: "#257de0", ink: "#ffffff" },
  { name: "Amber", light: "#f2a600", dark: "#cf8f00", ink: "#17181c" },
  { name: "Green", light: "#008a17", dark: "#007c14", ink: "#ffffff" },
  { name: "Pink", light: "#ee7fac", dark: "#dd6a9c", ink: "#17181c" },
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
  return PROJECT_COLORS.find((s) => s.light === hex);
};

export const isProjectColor = (hex: string) => PROJECT_COLORS.some((s) => s.light === hex);

export const hasProjectColor = (p: Colored) => !!swatchOf(p);

const pair = (s: Swatch) => (s.light === s.dark ? s.light : `light-dark(${s.light}, ${s.dark})`);

/** CSS colour that follows the theme; gray without one. */
export const projectColor = (p: Colored) => {
  const s = swatchOf(p);
  return s ? pair(s) : "var(--color-ink-faint)";
};

/** Text that reads on the solid colour. */
export const projectInk = (p: Colored) => swatchOf(p)?.ink ?? "var(--color-panel)";

export const swatchColor = pair;
