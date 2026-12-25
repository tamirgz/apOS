import type { ModulePagesManifest } from "@/core/modules/types.server";
import { TodayPage } from "./pages/TodayPage";
import { QueuePage } from "./pages/QueuePage";
import { PlanPage } from "./pages/PlanPage";
import { QuarterPage } from "./pages/QuarterPage";

export const todayPagesManifest: ModulePagesManifest = {
  id: "today",
  routes: {
    "": TodayPage,
    queue: QueuePage,
    // The Plan screen: /m/today/plan is today, /m/today/plan/YYYY-MM-DD another day.
    plan: PlanPage,
    "plan/[id]": PlanPage,
    // This quarter, or /m/today/quarter/2027-Q1.
    quarter: QuarterPage,
    "quarter/[id]": QuarterPage,
  },
};
