import { toolRefusal } from "./call.js";

// backlog.fix.cli-commands-open-governor-session: rks_analyze is protected and is admitted at the
// story flow's init state, so it runs in a story-flow Governor session (no problemId) that this
// command opens and ends through runGovernedCommand.
export async function handleAnalyzeCommand({ args, runGovernedCommand }) {
  const projectId = args[1];
  if (!projectId || projectId.startsWith("--")) {
    console.error("Usage: routekit analyze <projectId>");
    process.exit(2);
  }
  const session = await runGovernedCommand({ projectId, flowType: "story" }, async (callTool) => {
    const response = await callTool("rks_analyze", {});
    return { step: "rks_analyze", refused: toolRefusal(response), response };
  });
  if (session.ok && !session.result.refused && session.sessionEnd && session.sessionEnd.ok === true) {
    console.log(JSON.stringify(session.result.response, null, 2));
    process.exit(0);
  }
  console.error(JSON.stringify({ ok: false, command: "analyze", ...session }, null, 2));
  process.exit(1);
}
