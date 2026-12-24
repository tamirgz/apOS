import type { TimeboxKind } from "./schema";

/** How each box kind looks on the Plan screen — close to its Google colour, unless the theme sets its own --kind-*. */
export const KIND_META: Record<TimeboxKind, { label: string; color: string }> = {
  deep: { label: "Deep", color: "var(--kind-deep, var(--color-violet))" },
  shallow: { label: "Shallow", color: "var(--kind-shallow, var(--color-ion))" },
  admin: { label: "Admin", color: "var(--color-ink-dim)" },
  inbox: { label: "Inbox", color: "var(--color-gold)" },
  personal: { label: "Personal", color: "var(--kind-personal, var(--color-plasma))" },
};
