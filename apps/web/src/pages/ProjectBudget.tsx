import { api, type Project } from "../api";
import { usePoll } from "../hooks";
import { away } from "../server-watch";
import { Loader } from "../components/Loader";
import { LoadError } from "../components/LoadError";
import { ProjectBudgetBlock, type Spend } from "./ProjectBudgetBlock";

// The per-project spend block's layout and words live in ProjectBudgetBlock.tsx, so a render test can mount it with seeded
// figures in a headless browser (BOS-3744). Re-exported here so existing imports (Board, Funding) are unchanged.
export { FlaggedRunsList, ProjectBudgetBlock, ProjectLimitForm, costliestTasksCsv, costliestTasksCsvName } from "./ProjectBudgetBlock";

/**
 * What a project has cost on API and credit runs (subscription runs aren't in the dollar figures), the month being the UTC calendar month.
 * `heading` is the project's name, shown as this block's top heading on screens that list several projects (BOS-3744); the
 * project page leaves it out, since its page header already shows the name.
 */
export function ProjectBudget({ project, heading }: { project: Project; heading?: string }) {
  const spend = usePoll((signal) => api<Spend>(`/api/projects/${project.id}/spend?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`, { signal }), 30_000, `spend-${project.id}`);
  const s = spend.data;
  if (spend.error && !away(spend.error)) return <LoadError what="the budget" message={spend.error.message} onRetry={spend.reload} />;
  if (!s) return <Loader label="Loading the budget" />;
  return <ProjectBudgetBlock project={project} s={s} heading={heading} />;
}
