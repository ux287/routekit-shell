import path from "path";
import { listRuns } from "../planner/index.js";

export async function handlePlanCommand({ args, kv, SHELL_ROOT, printPlanHelp }) {
  if (kv.help) {
    printPlanHelp();
    process.exit(0);
  }
  const projectId = args[1] && !args[1].startsWith("--") ? args[1] : null;
  if (!projectId) {
    console.error("routekit plan requires <projectId> as the first argument.");
    printPlanHelp();
    process.exit(2);
  }
  // Handle --list flag
  if (kv.list) {
    const result = listRuns(SHELL_ROOT, projectId);
    console.log(result.text);
    process.exit(0);
  }
  // backlog.fix.cli-commands-open-governor-session: every planning form is refused before mcp-rks is
  // spawned (plan_ungoverned): a free-text task, --problem <storyId>, a bare story id and --problem -
  // (stdin is not read). rks_plan is admitted only in a story-flow Governor session after rks_refine,
  // and it starts the plan in a detached worker and returns status "planning"; only rks_plan_review in
  // that same session shows whether a plan was written. This command does not hold a session open for
  // that, so it plans nothing, calls no tool and sets no environment value. --list (above) still reads
  // run folders locally.
  console.error("routekit plan refused (plan_ungoverned): rks_plan runs asynchronously in a story-flow Governor session after rks_refine, and only rks_plan_review in that same session shows whether a plan was written. This command plans nothing. Plan a story through the Build Governor; routekit plan <projectId> --list still lists run folders.");
  process.exit(1);
}
