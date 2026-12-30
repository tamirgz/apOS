import { getProjectCategoryOrder } from "../actions";
import { ProjectGrid } from "../components/ProjectGrid";
import { getProjectsHome } from "../home";
import { getProjectCockpit } from "../queries";

export async function ProjectsPage() {
  const now = new Date();
  // This week's Sunday, as the week chart counts it.
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
  const [projects, categoryOrder, home] = await Promise.all([getProjectCockpit(), getProjectCategoryOrder(), getProjectsHome(since)]);
  return <ProjectGrid projects={projects} categoryOrder={categoryOrder} home={home} />;
}
