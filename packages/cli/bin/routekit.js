#!/usr/bin/env node
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import os from "os";
import { spawnSync } from "child_process";
// A second import from call.js: tests/unit/cli-call-batch-runner.test.mjs:550 pins the existing
// single-name handleCallCommand import line exactly, so the two are not merged.
import { buildServerEnv, defaultConnect, withGovernorSession } from "../src/cli/call.js";
import { handlePlanCommand } from "../src/cli/plan.js";
import { handleExecCommand } from "../src/cli/exec.js";
import { handleProjectCommand } from "../src/cli/project.js";
import { handleFetchAllowlistCommand } from "../src/cli/fetch-allowlist.js";
import { handleGuardCommand, approvalRecordedText } from "../src/cli/guard.js";
import { handlePhaseCommand, phaseApprovalRecordedText } from "../src/cli/phase-approval.js";
import { handleNotesCommand } from "../src/cli/notes.js";
import { handleWorkspaceCommand, createWorkspaceHelpers } from "../src/cli/workspace.js";
import { handleRagCommand } from "../src/cli/rag.js";
import { handleSnapshotCommand } from "../src/cli/snapshot.js";
import { handleAnalyzeCommand } from "../src/cli/analyze.js";
import { handleCallCommand } from "../src/cli/call.js";
import { handleBacklogCommand } from "../src/cli/backlog.js";
import { handlePublishCommand } from "../src/cli/publish.js";
import { runDoctor } from "../src/project/doctor.mjs";
import { handleDispatchCommand } from "../src/cli/dispatch.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SHELL_ROOT = path.resolve(process.env.ROUTEKIT_SHELL_ROOT || path.join(__dirname, "../../.."));
const _TEMPLATES_DIR = path.join(SHELL_ROOT, "templates");

const HOME = os.homedir();
const PROJECTS_ROOT = path.resolve(path.join(HOME, "Documents", "projects"));
const WORKSPACE_DIR = path.join(PROJECTS_ROOT, ".vscode");
const WORKSPACE_PATH = path.join(WORKSPACE_DIR, "projects.code-workspace");
const ROOT_VAULT = path.join(PROJECTS_ROOT, "notes");

// ---------- utils ----------
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function readJSON(p, fallback = {}) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; } }
function writeFileWithBackup(p, content) {
  ensureDir(path.dirname(p));
  if (fs.existsSync(p)) {
    const bak = p + `.bak.${Date.now()}`;
    fs.copyFileSync(p, bak);
    console.log("backup:", bak);
  }
  fs.writeFileSync(p, content);
  console.log("wrote:", p);
}
function writeJSON(p, obj) { writeFileWithBackup(p, JSON.stringify(obj, null, 2)); }
function copyDirNoOverwrite(srcDir, destDir) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  ensureDir(destDir);
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirNoOverwrite(src, dest);
      continue;
    }
    if (!entry.isFile()) continue;
    if (fs.existsSync(dest)) continue;
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
  }
}
// copyDir kept for backwards compatibility; not used in current scope.
function parseArgs(argv) {
  const parts = argv.slice(2);
  const cmd = parts[0];
  let idx = 1;
  let sub = null;
  if (parts[idx] && !parts[idx].startsWith("--")) {
    sub = parts[idx];
    idx += 1;
  }
  const kv = {};
  while (idx < parts.length) {
    const token = parts[idx];
    if (!token.startsWith("--")) {
      idx += 1;
      continue;
    }
    let [key, value] = token.replace(/^--/, "").split("=");
    if (value === undefined || value === "") {
      const next = parts[idx + 1];
      if (next && !next.startsWith("--")) {
        value = next;
        idx += 2;
      } else {
        value = true;
        idx += 1;
      }
    } else {
      idx += 1;
    }
    kv[key] = value;
  }
  return { cmd, sub, kv };
}
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { data += chunk; });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(data));
    if (process.stdin.isTTY) resolve("");
  });
}
function usage() {
  console.log(`routekit commands:

      project init          --id=<id> --stack=<stackId> --path=<abs path> [--branch-model=2-branch|3-branch] [--dev]
      project attach        --id=<id> --path=<abs path> [--stack=<stackId>] [--branch-model=2-branch|3-branch] [--vendor[=subtree|copy] --vendor-ref=<ref> --vendor-remote=<url> --git-init] [--yes] [--dev]
      project add-existing  --id=<id> --path=<abs path> [--stack=<stackId>]   # registry upsert only
      project adopt         --id=<id> --path=<abs path> [--stack=<stackId>] [--force-repin] [--from-release=<path>]
                            # register + upgrade + tell you to restart the child's MCP server
      project upgrade       --id=<id> | --all [--from-release=<path>] [--dry-run] [--no-backup]
      project list
      project info          --id=<id>
      project migrate-registry

      guard approve <storyId> [<storyId>...] [--key=<security key file>] [--path=<projectRoot>]
                            # signs this story's guard approval with your enrolled FIDO security key (its PIN and a touch); run it
                            # yourself in an interactive terminal (the server trusts only the signature)
      phase approve <storyId> [<path>...] [--at=<commit>] [--key=<security key file>] [--path=<projectRoot>]
                            # signs the exact bytes of an enforcement change (working tree, or --at a shipped commit) with
                            # your enrolled security key; rks_phase_repair releases an enforcement hold only on this signature

      fetch-allowlist list            [--path=<projectRoot>]
      fetch-allowlist add <host>      [--path=<projectRoot>]
      fetch-allowlist remove <host>   [--path=<projectRoot>]
                            # edits THIS project's .rks/project.json fetchRaw.allowedHosts (bare host, *.base or .base);
                            # add/remove must be run by a person in an interactive terminal and ask for confirmation

      plan <projectId> --list                 # lists run folders; planning is refused (plan_ungoverned)
      analyze <projectId>
      call --project <id> --batch <calls.json> [--flow open|ops] [--no-readback] [--continue-on-error]
      call --project <id> --tool <name> [--args '<json>' | --args-file <path>]
                            # Claude Code hooks do not run for CLI calls; governance is server-side (token gate, chain state, audit)

      dispatch --project <id> --actor <name> [--json] [--detach] "<intent>"
      dispatch --resume <runId> --answer <checkpointId> --actor <name> [--project <id>] [--json] [--detach] "<direction>"
      dispatch --status <runId> --project <id> --actor <name> [--json]
                            # routekit dispatch runs the project's real Dispatcher as headless Claude Code (claude -p,
                            # no --bare) so hooks, CLAUDE.md, skills and .mcp.json apply; stops only at K1-K5 checkpoints.
                            # --actor is required; reserved checkpoints belong to the user actor (shell env or ~/.config/routekit/dispatch.json). Release tools
                            # are never admitted on a fresh run; only on a --resume answered by the user actor (who started it).
                            # Requires a credential (keyless projects: routekit call). The run authenticates with the
                            # credential Claude Code resolves from your environment: an exported ANTHROPIC_API_KEY takes
                            # precedence over a claude.ai login. admissionCredential (api | subscription) in the result is
                            # the credential rks found in your environment at admission, not how Claude Code authenticated.
                            # exit codes: 0 complete; 1 refused or failed; 2 usage error; 3 awaiting_human / awaiting_user
                            # --detach: a detached background worker owns the run; --detach exits 0 once the worker is launched
                            # (one JSON line with runId and workerPid; worker_spawn_failed exits 1).
                            # --status: read-only run-record projection; --status exits 0 when the record is found, whatever
                            # the run's state. workerAlive is a pid-occupancy probe (false = no process holds the worker pid).

      verify-provenance --base <rev> --head <rev> [--since <sha>] [--mode warn|enforce] [--json]
                            # lists commits in base..head without an Rks-Provenance v1 trailer (merges skipped).
                            # --since defaults to .rks/project.json commitProvenance.since. Detection only; the
                            # trailer is forgeable. exit: warn always 0; enforce 1 on any ungoverned/unverifiable
                            # commit or an unresolvable base/since (skipped), else 0.

      notes seed      --toSlug=<slug> --toVault=<abs path> [--domains=design,docs]
      notes export    --vault=<abs> [--out=<dir>] [--types=blog,docs]

      workspace add      --path=<abs> [--name=<label>]
      workspace remove   --path=<abs>
      workspace rename   --path=<abs> --name=<label>
      workspace list     [--pretty]
      workspace prune
      workspace fix      # dedupe & sort by name/path, keeps projects root

      workspace health

      rag ingest|embed --project=<abs path>    # placeholders
      snapshot         --project=<abs path>    # placeholder
      apply <projectId> <label>               # refused: rks_apply is admitted in no Governor chain state

      backlog list     [--status=<status>] [--pretty]
      backlog import   [--file=<path>] [--slug=<slug>]
      backlog status   <slug> <new-status>

      publish          [--remote=<name>] [--profile=<name>] [--branch=<name>] [--dry-run] [-m <msg>] [--root=<path>] [--yes]
                       # fresh-process re-publish to a configured remote (default rks-public), no formal release
    `); process.exit(1);
}

function printPlanHelp() {
  console.log(`Usage:
        routekit plan <projectId> --list

    routekit plan generates no plan. A free-text task, --problem <storyId>, a bare story id and
    --problem - are all refused (plan_ungoverned) before mcp-rks is spawned: rks_plan runs
    asynchronously in a story-flow Governor session after rks_refine, and only rks_plan_review in
    that same session shows whether a plan was written. Plan a story through the Build Governor.
    `);
}

function printRagHelp() {
  console.log(`Usage:
        routekit rag init <projectId>
        routekit rag embed <projectId>
        routekit rag query <projectId> "question text"

    Examples:
        routekit rag init testsite
        routekit rag embed testsite
        routekit rag query testsite "navigation about page missing"
    `);
}

// backlog.fix.cli-commands-open-governor-session: the one path by which a routekit verb reaches a
// protected rks tool. It spawns mcp-rks with buildServerEnv's env (the token-gate bypass variables
// removed, RKS_VIA=call), opens a Governor session, runs the verb's calls with the session token and
// ends the session on every path (withGovernorSession). It sets no environment value that disarms the
// gate and has no tokenless fallback.
async function runGovernedCommand({ projectId, flowType, problemId = null }, fn) {
  const failed = (reason, error) => ({ ok: false, reason, error, result: null, sessionEnd: null });
  // An inherited project root binds only the project it was exported for: it is used when the
  // inherited ROUTEKIT_PROJECT_ID names this projectId (the smoke fixture setup exports all three).
  // Otherwise the registry decides, as routekit call does.
  const inheritedRoot = process.env.ROUTEKIT_PROJECT_ROOT || process.env.RKS_PROJECT_ROOT || null;
  let projectRoot = inheritedRoot && process.env.ROUTEKIT_PROJECT_ID === projectId ? inheritedRoot : null;
  if (!projectRoot) {
    try {
      const { getProjectById } = await import("../src/project/index.js");
      const record = getProjectById(projectId, SHELL_ROOT);
      projectRoot = record ? record.root || record.path || null : null;
    } catch (err) {
      return failed("registry_unreadable", err?.message || String(err));
    }
  }
  if (!projectRoot) return failed("project_not_found", `project not found in registry: ${projectId}`);
  const { env } = buildServerEnv(process.env, { projectId, projectRoot });
  let conn;
  try {
    conn = await defaultConnect({ SHELL_ROOT, env });
  } catch (err) {
    return failed("connect_failed", `could not start mcp-rks: ${err?.message || err}`);
  }
  let report;
  try {
    report = await withGovernorSession({ client: conn.client, projectId, flowType, problemId }, fn);
  } catch (err) {
    report = failed("session_threw", err?.message || String(err));
  }
  try {
    await conn.close();
  } catch (err) {
    // A close failure does not discard the completed report; it is recorded beside it.
    report = { ...report, closeError: err?.message || String(err) };
  }
  return report;
}

// ---------- command router ----------
const { cmd, sub, kv } = parseArgs(process.argv);
if (!cmd) usage();

if (cmd === "plan") {
  await handlePlanCommand({ args: process.argv.slice(2), kv, SHELL_ROOT, printPlanHelp });
}

if (cmd === "verify-provenance") {
  // backlog.feat.commit-provenance-ci-verifier: the verb and the module's direct-invocation main
  // guard share runCli, so flag parsing, output and exit codes (exitCodeFor) cannot diverge.
  // --since defaults to .rks/project.json commitProvenance.since in the working directory.
  const { runCli } = await import("../src/provenance/verify-provenance.mjs");
  const exitCode = runCli(process.argv.slice(3), { cwd: process.cwd() });
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(exitCode);
}

if (cmd === "call") {
  await handleCallCommand({ args: process.argv.slice(2), SHELL_ROOT });
}

if (cmd === "dispatch") {
  // backlog.feat.routekit-dispatch-headless: handleDispatchCommand never exits; it returns the exit code.
  // backlog.feat.dispatch-detach-status: a --detach launch has already unref'd its worker, which runs
  // detached in its own process group, so process.exit here does not end it. The worker's own hidden
  // re-entry also arrives here and exits with the worker's exit code once it has finalized the record.
  const { exitCode } = await handleDispatchCommand({ args: process.argv.slice(2), kv, SHELL_ROOT });
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(exitCode);
}

if (cmd === "analyze") {
  await handleAnalyzeCommand({ args: process.argv.slice(2), runGovernedCommand });
}

if (cmd === "apply") {
  // backlog.fix.cli-commands-open-governor-session: routekit apply used to call runApplyTool in this
  // process, so the rks_apply token gate, chain state and audit never ran. rks_apply is admitted in no
  // Governor chain state, so there is no governed path: the command is refused and writes nothing.
  console.error("routekit apply refused (apply_ungoverned): rks_apply is admitted in no Governor chain state, and this command no longer applies a plan in-process. Plan and execute a story through the Build Governor (rks_plan then rks_exec in one story-flow session).");
  process.exit(1);
}

if (cmd === "exec") {
  await handleExecCommand({ kv, SHELL_ROOT, readStdin, ensureDir });
}

if (cmd === "project") {
  await handleProjectCommand({ sub, kv, SHELL_ROOT, args: process.argv.slice(2) });
}

if (cmd === "guard") {
  // backlog.feat.guard-change-refused-before-build: the user signs a guard story's approval with an
  // enrolled security key. A convenience only; the server verifies the signature on every check.
  let res;
  try {
    res = await handleGuardCommand({ sub, kv, args: process.argv.slice(2) });
  } catch (err) {
    res = { ok: false, error: err?.message || String(err) };
  }
  if (!res.ok) console.error(`guard: ${res.error}`);
  else console.log(approvalRecordedText(res));
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(res.ok ? 0 : 1);
}

if (cmd === "phase") {
  // backlog.feat.phase-repair-enforcement-approval-signed: the user signs the exact bytes of an enforcement change
  // with an enrolled security key. A convenience only; the server verifies the signature on every check.
  let res;
  try {
    res = await handlePhaseCommand({ sub, kv, args: process.argv.slice(2) });
  } catch (err) {
    res = { ok: false, error: err?.message || String(err) };
  }
  if (!res.ok) console.error(`phase: ${res.error}`);
  else console.log(phaseApprovalRecordedText(res));
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(res.ok ? 0 : 1);
}

if (cmd === "system-file") {
  // The raw argument list: parseArgs drops the story id. The module is loaded only for this command.
  const { runSystemFileApply } = await import("../src/cli/system-file.js");
  const { exitCode } = await runSystemFileApply({ args: process.argv.slice(2) });
  process.exit(exitCode);
}

if (cmd === "fetch-allowlist") {
  // backlog.feat.fetch-allowlist-owner-cli: human-run editor for THIS project's
  // .rks/project.json fetchRaw.allowedHosts; add/remove require an interactive terminal.
  const res = await handleFetchAllowlistCommand({ sub, kv, args: process.argv.slice(2) });
  if (!res.ok) {
    console.error(`fetch-allowlist: ${res.error}`);
  } else if (res.op === "list") {
    if (res.allowedHosts.length === 0) console.log("(no fetchRaw.allowedHosts entries)");
    for (const h of res.allowedHosts) console.log(h);
  } else {
    const verb = res.op === "add" ? "added" : "removed";
    console.log(res.changed ? `${verb} '${res.host}'` : `no change: '${res.host}' ${res.op === "add" ? "already present" : "not present"}`);
    console.log(`fetchRaw.allowedHosts: ${JSON.stringify(res.allowedHosts)}`);
  }
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(res.ok ? 0 : 1);
}

if (cmd === "notes") {
  await handleNotesCommand({ sub, kv, SHELL_ROOT, ensureDir });
}

if (cmd === "workspace") {
  const helpers = createWorkspaceHelpers({
    PROJECTS_ROOT,
    WORKSPACE_DIR,
    WORKSPACE_PATH,
    ROOT_VAULT,
    ensureDir,
    readJSON,
    writeJSON,
  });
  await handleWorkspaceCommand({ sub, kv, helpers });
}

if (cmd === "rag") {
  await handleRagCommand({ args: process.argv.slice(2), kv, SHELL_ROOT, printRagHelp });
}

if (cmd === "backlog") {
  await handleBacklogCommand({ sub, kv, SHELL_ROOT });
}

if (cmd === "publish") {
  await handlePublishCommand({ kv, SHELL_ROOT, args: process.argv.slice(2) });
}

// `routekit doctor claude-cli [--project <id>] [--timeout-ms <n>] [--spawn-mode default|detached|attached] [--json]`
// (backlog.feat.routekit-doctor-claude-cli-plan-path). Exit 0 ok, 1 failure, 2 planner not on claude-cli.
if (cmd === "doctor" && sub === "claude-cli") {
  try {
    const { runDoctorClaudeCli, resolveDoctorProject, DEFAULT_PROBE_TIMEOUT_MS } = await import("../src/project/doctor-claude-cli.mjs");
    const target = resolveDoctorProject({ shellRoot: SHELL_ROOT, projectId: typeof kv.project === "string" ? kv.project : null });
    if (target.error) {
      console.error(`doctor claude-cli: ${target.error}`);
      process.exit(1);
    }
    const timeoutRaw = kv["timeout-ms"];
    const timeoutMs = timeoutRaw === undefined || timeoutRaw === true ? DEFAULT_PROBE_TIMEOUT_MS : Number(timeoutRaw);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      console.error(`doctor claude-cli: --timeout-ms must be a positive number (got ${timeoutRaw})`);
      process.exit(1);
    }
    const spawnMode = typeof kv["spawn-mode"] === "string" ? kv["spawn-mode"] : "default";
    const json = kv.json === true || kv.json === "true";
    const { exitCode } = await runDoctorClaudeCli({
      shellRoot: SHELL_ROOT, projectRoot: target.projectRoot, projectId: target.projectId,
      timeoutMs, spawnMode, json,
    });
    process.exit(exitCode);
  } catch (err) {
    console.error(`doctor claude-cli failed: ${err?.message || err}`);
    process.exit(1);
  }
}

if (cmd === "doctor") {
  const dryRun = kv["dry-run"] === true || kv["dry-run"] === "true";
  try {
    const result = await runDoctor({ shellRoot: SHELL_ROOT, dryRun });
    const f = result.findings;
    console.log(`routekit doctor — ${dryRun ? "DRY RUN " : ""}exit=${result.exitCode}`);
    if (f.shellTemplateDrift && !f.shellTemplateDrift.ok) {
      console.log(`  shell template drift: ${(f.shellTemplateDrift.issues || []).join("; ") || "drift detected"}`);
    }
    for (const c of f.childHooksDrift) {
      // backlog.fix.doctor-repins-release-pinned-children: a skipped entry (child pinned to another
      // shell) has no drift result; the child is reported once, on the pinned / NON-RECOVERABLE line.
      if (c.skipped) continue;
      if (!c.drift.ok) console.log(`  child ${c.id}: hooks drift: ${(c.drift.issues || []).join("; ")}`);
    }
    // Check 6 — backlog.fix.child-hook-registration-repair-and-audit. Without this line
    // the finding lives only in the returned object, and the operator sees a green doctor
    // over a child whose entire guardrail layer is inert.
    for (const c of f.childHookRegistration || []) {
      if (c.skipped) continue; // pinned to another shell: not checked here (see the pinned line)
      if (!c.ok) {
        const detail = c.detail && c.detail.length ? ` (${c.detail.join(", ")})` : "";
        console.log(`  child ${c.id}: hook registration: ${c.reason}${detail}`);
      }
    }
    // Check 7 — backlog.fix.child-rks-permission-allow-list.
    for (const c of f.childPermissionAllow || []) {
      if (c.skipped) continue; // pinned to another shell: not checked here (see the pinned line)
      if (c.reason === "opted-out") {
        console.log(`  child ${c.id}: rks permissions: opted out (manageAllowList: false) — not managed`);
      } else if (c.file) {
        console.log(`  child ${c.id}: rks permissions: ${c.reason}`);
      } else if (c.missing && c.missing.length) {
        const verb = dryRun ? "would add" : "added";
        console.log(`  child ${c.id}: rks permissions: ${verb} ${c.missing.join(", ")}`);
      } else if (!c.ok) {
        console.log(`  child ${c.id}: rks permissions: ${c.reason}`);
      }
    }
    for (const c of f.childMcpPointer) {
      // backlog.fix.doctor-repins-release-pinned-children: this shell wrote nothing for Checks 2, 3, 5,
      // 6, 7 and 8 for a child pinned to another rks shell (Checks 2, 5, 6, 7 and 8 not run; Check 3
      // judged the pointer read-only, no repin; Check 9a may still append .gitignore rules); that
      // shell's doctor repairs it.
      if (c.judgedBasis === "release-pin") {
        console.log(`  child ${c.id}: pinned to ${c.judgedAgainst} — run that shell's doctor to repair`);
      }
      // A release pin is healthy, so this line never prints for one; a stale pin still prints it.
      if (c.exists && !c.healthy) console.log(`  child ${c.id}: .mcp.json points outside shellRoot → ${c.pointer}`);
    }
    for (const c of f.childRegistryPresence) {
      if (c.missing) console.log(`  child ${c.id}: missing from registry`);
    }
    for (const c of f.childSchemaVersion) {
      if (c.skipped) continue; // pinned to another shell: not migrated here (see the pinned / NON-RECOVERABLE line)
      if (c.result && !c.result.noOp) console.log(`  child ${c.id}: schema migrated ${c.result.fromVersion}→${c.result.currentVersion}`);
      if (c.error) console.log(`  child ${c.id}: schema check failed — ${c.error}`);
    }
    // Check 9a — backlog.fix.doctor-child-runtime-gitignore-repair-and-tracked-audit.
    for (const c of f.childRuntimeGitignore || []) {
      const missing = Array.isArray(c.missing) ? c.missing : [];
      if (c.reason === "content-only") {
        console.log(`  child ${c.id}: runtime .gitignore: skipped (content-only)`);
      } else if (c.dryRun && missing.length) {
        console.log(`  child ${c.id}: runtime .gitignore: would add ${missing.join(", ")}`);
      } else if (!c.ok) {
        const still = missing.length ? ` (missing ${missing.join(", ")})` : "";
        console.log(`  child ${c.id}: runtime .gitignore: FAILED — ${c.reason}${still}`);
      } else if (Array.isArray(c.added) && c.added.length) {
        console.log(`  child ${c.id}: runtime .gitignore: added ${c.added.join(", ")}`);
      } else if (missing.length === 0) {
        console.log(`  child ${c.id}: runtime .gitignore: ok`);
      } else {
        console.log(`  child ${c.id}: runtime .gitignore: unrecognised result`);
      }
    }
    // Check 9b — report only; doctor never untracks. One line per child, so a skipped or
    // failed audit never renders like a clean one (ARCH Item 10, R9).
    for (const c of f.childTrackedRuntimeArtifacts || []) {
      if (c.error) {
        console.log(`  child ${c.id}: tracked runtime artifacts: audit FAILED — ${c.reason}`);
      } else if (c.skipped) {
        console.log(`  child ${c.id}: tracked runtime artifacts: audit skipped — ${c.reason}`);
      } else if (Array.isArray(c.files) && c.files.length) {
        console.log(`  child ${c.id}: tracked runtime artifacts: ${c.files.length} tracked (reported only; untracking is the user's decision)`);
        for (const file of c.files) console.log(`    ${file}`);
      } else if (Array.isArray(c.files)) {
        console.log(`  child ${c.id}: tracked runtime artifacts: ok (none tracked)`);
      } else {
        console.log(`  child ${c.id}: tracked runtime artifacts: unrecognised audit result`);
      }
    }
    // Check 10 — report only; doctor never repairs the hook. One line per content-only child, so
    // an active hook shows too.
    for (const c of f.childContentOnlyPrePush || []) {
      if (c.skipped) {
        console.log(`  child ${c.id}: content-only pre-push: skipped — ${c.reason}`);
      } else if (c.state === "active") {
        console.log(`  child ${c.id}: content-only pre-push: active`);
      } else {
        console.log(`  child ${c.id}: content-only pre-push: inactive (${(c.reasons || []).join(", ")})`);
      }
    }
    // Check 11 — backlog.fix.routekit-doctor-cli-prints-prompt-drift. One line per child, so a
    // skipped or unverifiable check never renders like a clean one. Classified in order, first
    // match wins; skipped and unverifiable are decided BEFORE drifted/missing are read. Files are
    // named by basename only. "(would sync)" is keyed on this command's own dryRun flag, never on
    // postFix being absent: a wet-run drift entry without postFix means the sync or its re-check
    // threw (the shape does not say which), and the NON-RECOVERABLE line carries the error.
    const promptDriftSummary = (e) => {
      const parts = [];
      if (e.drifted.length) parts.push(`drifted: ${e.drifted.join(", ")}`);
      if (e.missing.length) parts.push(`missing: ${e.missing.join(", ")}`);
      return parts.join("; ");
    };
    for (const c of f.childPromptDrift || []) {
      const head = `  child ${c.id}: prompt drift:`;
      if (c.skipped === true) {
        console.log(`${head} skipped — ${c.reason}`);
      } else if (c.unverifiable === true) {
        console.log(`${head} UNVERIFIABLE — ${c.reason}`);
      } else if (c.ok === true) {
        console.log(`${head} ok`);
      } else if (c.ok === false && Array.isArray(c.drifted) && Array.isArray(c.missing)) {
        const summary = promptDriftSummary(c);
        if (dryRun) {
          console.log(`${head} ${summary} (would sync)`);
        } else if (c.postFix && typeof c.postFix === "object") {
          const post = c.postFix;
          const after = post.ok === true
            ? "ok"
            : `still ${Array.isArray(post.drifted) && Array.isArray(post.missing) ? promptDriftSummary(post) : "unrecognised result"}`;
          console.log(`${head} ${summary} — after sync: ${after}`);
        } else {
          console.log(`${head} ${summary} — fix or re-check failed, result unknown (see NON-RECOVERABLE)`);
        }
      } else {
        console.log(`${head} unrecognised result`);
      }
    }
    // Check 12 — backlog.feat.detect-project-test-runner. Report only. One line per result line per
    // child, so a skipped or failed detection never renders like a clean one (R9).
    for (const c of f.childTestRunner || []) {
      const head = `  child ${c.id}: test runner:`;
      if (c.skipped === true) {
        console.log(`${head} skipped — ${c.reason}`);
      } else if (c.ok === false) {
        console.log(`${head} detection FAILED — ${c.error || "unknown error"}`);
      } else if (c.ok === true) {
        for (const line of Array.isArray(c.lines) ? c.lines : []) console.log(`${head} ${line}`);
        // Each unsupported runner's issue text, indented after the lines, then the local issue note
        // routekit doctor recorded it in (backlog.feat.local-issue-notes).
        const notes = Array.isArray(c.issueNotes) ? c.issueNotes : [];
        for (const it of Array.isArray(c.issueTexts) ? c.issueTexts : []) {
          console.log(`${head} issue text for ${it.runner} (${it.folder === "." ? "project root" : it.folder}):`);
          for (const l of String(it.text).split("\n")) console.log(l ? `      ${l}` : "");
          const n = notes.find((x) => x && typeof x.runner === "string" && x.runner.toLowerCase() === String(it.runner).toLowerCase());
          if (n && n.noteName) {
            const state = n.created !== true
              ? `(already recorded, status ${n.status || "unknown"})`
              : n.committed === true
                ? "(recorded now)"
                : `(written but not committed: ${n.commitError || "unknown reason"})`;
            console.log(`${head} Issue note: notes/${n.noteName}.md ${state}`);
          }
        }
        if (c.issueNotesError) console.log(`${head} issue notes not recorded — ${c.issueNotesError}`);
        if (c.notStoredReason === "dry_run") console.log(`${head} not stored (dry run)`);
        else if (c.notStoredReason === "not_managed") console.log(`${head} not stored (pinned to another shell)`);
      } else {
        console.log(`${head} unrecognised result`);
      }
    }
    for (const nr of f.nonRecoverable) {
      console.log(`  NON-RECOVERABLE check=${nr.check}${nr.id ? " id=" + nr.id : ""}: ${nr.reason}`);
    }
    // backlog.fix.child-agent-prompts-never-refreshed-and-drift-invisible — a fixer that overwrote a
    // differing child prompt file names it and its backup; an entry without differences prints nothing.
    for (const a of f.appliedFixers) {
      for (const d of Array.isArray(a.differences) ? a.differences : []) {
        console.log(`  child ${a.id}: ${a.fixer} overwrote ${d.path} (differed from the shell copy; prior content backed up to ${d.backupPath})`);
      }
    }
    console.log(`  fixers applied: ${f.appliedFixers.length}; succeeded: ${f.succeeded}; failed: ${f.failed}`);
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`doctor failed: ${err?.message || err}`);
    process.exit(1);
  }
}

if (cmd === "run" && sub === "status") {
  const rawArgs = process.argv.slice(2);
  const projectId = rawArgs[2];
  if (!projectId || projectId.startsWith("--")) {
    console.error("usage: routekit run status <projectId> [--limit=<n>]");
    process.exit(2);
  }
  const limit = kv.limit ? Math.max(1, parseInt(kv.limit, 10) || 5) : 5;
  const { getProjectById } = await import("../src/project/index.js");
  const project = getProjectById(projectId, SHELL_ROOT);
  if (!project || !(project.root || project.path)) {
    console.error(`Project not found: ${projectId}`);
    process.exit(1);
  }
  const projectRoot = project.root || project.path;
  const runsDir = path.join(projectRoot, ".rks", "runs");
  if (!fs.existsSync(runsDir)) {
    console.log(`No runs recorded for project ${projectId}.`);
    process.exit(0);
  }
  const entries = fs
    .readdirSync(runsDir)
    .filter((name) => {
      const full = path.join(runsDir, name);
      return fs.statSync(full).isDirectory();
    })
    .sort()
    .reverse()
    .slice(0, limit);
  if (!entries.length) {
    console.log(`No runs recorded for project ${projectId}.`);
    process.exit(0);
  }
  const rows = entries.map((runId) => {
    const folder = path.join(runsDir, runId);
    const planPath = path.join(folder, "plan.json");
    const metaPath = path.join(folder, "run.json");
    let plan = {};
    let meta = {};
    if (fs.existsSync(planPath)) {
      try {
        plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
      } catch {
        plan = {};
      }
    }
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        meta = {};
      }
    }
    const slugFromRun = runId.includes("_") ? runId.split("_").slice(1).join("_") : runId;
    return {
      runId,
      createdAt: meta.createdAt || plan.generatedAt || null,
      baseBranch: meta.baseBranch || project.baseBranch || "dev",
      rksBranch: meta.rksBranch || `rks/${plan.slug || slugFromRun}`,
      label: plan.slug || plan.task || plan.problemId || slugFromRun,
      problemId: plan.problemId || null,
      task: plan.task || null,
      runFolder: path.relative(SHELL_ROOT, folder),
    };
  });
  console.log(JSON.stringify({ projectId, runs: rows }, null, 2));
  process.exit(0);
}

if (cmd === "hub") {
  if (sub === "rebuild") {
    const mode = kv.mode || "links";
    const root = process.env.HOME + "/Documents/projects";
    const rootVault = root + "/notes";
    const { rebuildHub } = await import("../src/hub-rebuild.js");
    const res = await rebuildHub({ root, rootVault, mode });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
}

if (cmd === "snapshot") {
  const handled = await handleSnapshotCommand({ cmd, sub, kv });
  if (handled) process.exit(0);
}

// backlog.fix.cli-commands-open-governor-session: no re-export. A protected tool is reached only
// through runGovernedCommand inside this file; packages/cli/src/mcp/index.js re-exports the session
// helpers from src/cli/call.js instead, so importing it never runs this command router.

usage();
