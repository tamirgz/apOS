"use client";

import { MilestoneStrip } from "./MilestonesView";
import { useWorkSurface } from "./work-live";

/** The milestone strip on a project's Overview, fed by the Work surface it sits in (so its data is sent once). */
export function ProjectMilestoneStrip() {
  const work = useWorkSurface();
  return work && <MilestoneStrip bundle={work.bundle} items={work.items} />;
}
