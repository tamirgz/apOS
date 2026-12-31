import { lastActiveLabel, timeAgo } from "@/core/ui/time";
import Link from "next/link";
import { isUuid } from "@/core/ai/refs";
import { db } from "@/core/db/client";
import type { ModuleRouteProps } from "@/core/modules/types.server";
import { GlassPanel } from "@/core/ui/GlassPanel";
import {
  completeProjectNextAction,
  listProjectCategories,
  setProjectCategory,
  setProjectColor,
  clearProjectHealth,
  setProjectGoal,
  setProjectNextAction,
  setProjectRepo,
} from "../actions";
import { usableRepoPath } from "../repo";
import { AdvisorPanel } from "../components/AdvisorPanel";
import { getProjectCockpitById } from "../queries";
import { ProjectPlan, ProjectRepo, ProjectVitals } from "../components/CockpitHeader";
import { HEALTH_META } from "../health";
import { ProjectAttention } from "../components/ProjectAttention";
import { DeleteProjectButton } from "../components/DeleteProjectButton";
import { ProjectNotes } from "../components/ProjectNotes";
import { ProjectFiles } from "../components/ProjectFiles";
import { PrefetchDecisions, ProjectDecisionsTab } from "../components/ProjectDecisionsTab";
import { ProjectDocs } from "../components/ProjectDocs";
import { ProjectTitle } from "../components/ProjectTitle";
import { WorkView } from "../../tasks/components/WorkView";
import { packWork } from "../../tasks/pack";
import { loadWorkData } from "../../tasks/queries";
import { listProjectFiles } from "../files-actions";
import { listProjectDocs } from "../docs-actions";
import { decisionsStamp } from "../decisions";

function NoProject() {
  return (
    <GlassPanel className="flex flex-col items-center gap-3 px-8 py-20 text-center">
      <p className="font-mono text-[11px] uppercase tracking-[0.35em] text-flare">
        signal lost
      </p>
      <h2 className="font-display text-3xl font-semibold text-ink">
        No project answers at this id
      </h2>
      <Link
        href="/m/projects"
        className="mt-2 rounded-lg border border-plasma/30 px-4 py-2 font-mono text-xs uppercase tracking-widest text-plasma transition hover:bg-plasma/10"
      >
        back to projects
      </Link>
    </GlassPanel>
  );
}

export async function ProjectDetailPage({ params }: ModuleRouteProps) {
  const [id] = params;
  if (!isUuid(id)) return <NoProject />;

  const { listNotesForProject } = await import("@/modules/notes/actions");
  const { listAttentionForProject } = await import("@/modules/today/queries");
  const [project, work, projectNotes, attention, projectFiles, categories, docs, decisions] = await Promise.all([
    getProjectCockpitById(id),
    loadWorkData(id),
    listNotesForProject(id).catch(() => []),
    listAttentionForProject(id).catch(() => []),
    listProjectFiles(id),
    listProjectCategories(),
    listProjectDocs(id),
    decisionsStamp(db, id),
  ]);
  if (!project) return <NoProject />;

  const waiting = attention.filter((a) => a.status === "open");
  const { health } = project.resolvedHealth;
  // A paused project has no health to judge: say that it is paused, not that it is on track.
  const word = project.status === "active" ? (health === "on_track" ? null : HEALTH_META[health].label) : project.status;
  const repoReady = !!usableRepoPath(project.id, project.repoUrl);

  return (
    <div className="flex flex-col gap-6">
      <PrefetchDecisions projectId={project.id} stamp={decisions.stamp} />
      <WorkView
        data={packWork(work)}
        projectId={project.id}
        docs={{ count: docs.length, node: <ProjectDocs projectId={project.id} docs={docs} /> }}
        decisions={{ count: decisions.count, node: <ProjectDecisionsTab projectId={project.id} stamp={decisions.stamp} /> }}
        head={{
          crumb: (
            <>
              <span>apOS</span> /{" "}
              <Link href="/m/projects" className="transition hover:text-ink">
                projects
              </Link>{" "}
              / <b>{project.name}</b>
            </>
          ),
          title: <ProjectTitle id={project.id} name={project.name} size="head" />,
          status: word ? { word: word.charAt(0).toUpperCase() + word.slice(1), bad: project.status === "active" } : undefined,
          needsYou: waiting.length,
          askLabel: "Ask",
          askQuery: `Everything on ${project.name} — current status, open work, and risks`,
        }}
        overview={{
          plan: {
            node: (
              <>
                <ProjectPlan
                  id={project.id}
                  goal={project.goal}
                  nextAction={project.nextAction}
                  setGoal={setProjectGoal}
                  setNextAction={setProjectNextAction}
                  completeNextAction={completeProjectNextAction}
                />
                <ProjectVitals
                  id={project.id}
                  projectKey={project.key}
                  color={project.color}
                  status={project.status}
                  description={project.description}
                  category={project.category}
                  categories={categories}
                  health={health}
                  healthReason={project.resolvedHealth.reason}
                  healthSource={project.resolvedHealth.source}
                  lastActive={lastActiveLabel(project.lastActivityAt)}
                  setCategory={setProjectCategory}
                  setColor={setProjectColor}
                  clearHealth={clearProjectHealth}
                />
                <section className="pj-sec">
                  <h4>Delete</h4>
                  <div className="pt-1">
                    <DeleteProjectButton id={project.id} />
                  </div>
                </section>
              </>
            ),
          },
          advice: {
            note: project.advisorUpdatedAt ? timeAgo(project.advisorUpdatedAt) : undefined,
            node: (
              <AdvisorPanel
                projectId={project.id}
                state={project.advisorState}
                blocker={project.advisorBlocker}
                next={project.advisorNext}
                updatedAt={project.advisorUpdatedAt}
              />
            ),
          },
          needs: {
            note: waiting.length || undefined,
            node: <ProjectAttention items={waiting.map((a) => ({ id: a.id, type: a.type, title: a.title, body: a.body }))} />,
          },
          notes: { note: projectNotes.length || undefined, node: <ProjectNotes projectId={project.id} notes={projectNotes} /> },
          files: { note: projectFiles.length || undefined, node: <ProjectFiles projectId={project.id} files={projectFiles} /> },
          repo: {
            note: !project.repoUrl ? "not linked" : project.repoSyncError ? "sync failed" : repoReady ? "synced" : "copying",
            node: (
              <ProjectRepo
                id={project.id}
                repoUrl={project.repoUrl}
                repoReady={repoReady}
                repoSyncedAt={project.repoSyncedAt}
                repoSyncError={project.repoSyncError}
                repoDigest={project.repoDigest}
                imported={work.items.some((t) => t.externalRef?.startsWith("plane:"))}
                setRepo={setProjectRepo}
              />
            ),
          },
        }}
      />
    </div>
  );
}
