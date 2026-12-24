import type { ModuleRouteProps } from "@/core/modules/types.server";
import { QuarterBoard } from "../components/QuarterBoard";
import { YearGrid } from "../components/YearGrid";
import { localDate } from "../plan";
import { getQuarter } from "../quarter-data";

/** /m/today/quarter[/2027-Q1]: the quarter's goals, and the year of finished work behind them. */
export async function QuarterPage({ params }: ModuleRouteProps) {
  const view = await getQuarter(params[1]);
  return (
    <div className="flex flex-col gap-4">
      <QuarterBoard key={view.quarter} quarter={view.quarter} goals={view.goals} milestones={view.milestones} />
      <YearGrid year={view.year} shipped={view.shipped} today={localDate(new Date())} />
    </div>
  );
}
