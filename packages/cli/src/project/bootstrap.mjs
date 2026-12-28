import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn as spawnAsync, spawnSync } from "node:child_process";
import { globSync } from "glob";
import YAML from "yaml";
import { upsertProject } from "./index.js";
import { sameDirectory, SelfSyncRefusedError, writeChildSkillsManifest } from "./sync.mjs";
import {
  readShellIdentity,
  substituteSourceIdentity,
} from "./source-identity.mjs";
import { loadSkillsExclude } from "./skills-manifest.mjs";
import { getRagConfig } from "../rag/config.mjs";
import { getDefaultVendoredMcpConfig, getDefaultWorkspaceMcpConfig, mergeMcpConfig } from "../mcp/config.mjs";
import { vendorViaCopy, vendorViaSubtree } from "../vendor/toolchain.mjs";
import {
  normalizeProtectedConfig,
  mergeProtectedConfigs,
  writeProjectProtectedConfig,
  projectProtectedRelativePath,
} from "../../../mcp-rks/src/server/project.mjs";
import { detectAndStoreTestRunner, writeTestRunnerRecord, TEST_RUNNER_RECORD_REL } from "../../../mcp-rks/src/shared/test-runner-detection.mjs";
import { readRksVersion } from "./read-rks-version.mjs";
import { backupBeforeWrite } from "./backup-path.mjs";
import { ensureCursorMcpJson, CURSOR_MCP_REL } from "./cursor-mcp.mjs";
import { ensureCursorHooks, CURSOR_HOOKS_REL } from "./cursor-hooks.mjs";
import {
  CHILD_RKS_ALLOW_RULES,
  CHILD_RKS_ASK_RULES,
  mergeRksPermissionAllow,
  readChildProjectConfig,
} from "./child-permissions.mjs";
import {
  CONTENT_ONLY_VENDOR_CONFLICT,
  readContentOnly,
  listSeededNotePaths,
  listVaultRootExcludes,
  listRootInstructionExcludes,
  composeContentOnlyExtraPaths,
  vaultRootLookupWarning,
  rootInstructionLookupWarning,
  runEntryLookup,
  writeContentOnlyExclude,
  applyContentOnlyGuards,
  applyContentOnlyOffRail,
  contentOnlyPrePushWarning,
  inspectContentOnlyPrePush,
} from "./content-only.mjs";
import { refreshRksDispatcherRules, rksDispatcherRulesWarning } from "./claude-md-managed.mjs";
import { refreshRksCursorRules, RKS_CURSOR_RULES_REL } from "./cursor-rules.mjs";
import { isRksShellRoot, RKS_SHELL_NOT_APPLICABLE_REASON } from "./shell-root.mjs";

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function readJSON(p, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function writeFileWithBackup(p, content) {
  ensureDir(path.dirname(p));
  backupBeforeWrite(p);
  fs.writeFileSync(p, content);
}

function writeJSONWithBackup(p, obj) {
  writeFileWithBackup(p, JSON.stringify(obj, null, 2) + "\n");
}

export function copyDirNoOverwrite(srcDir, destDir) {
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

function ensureDendronYml({ projectRoot, projectId }) {
  const dendronPath = path.join(projectRoot, "dendron.yml");
  let needsWrite = false;
  if (!fs.existsSync(dendronPath)) {
    needsWrite = true;
  } else {
    try {
      const parsed = YAML.parse(fs.readFileSync(dendronPath, "utf8"));
      const vaults = parsed?.workspace?.vaults;
      if (parsed?.version !== 5 || !Array.isArray(vaults) || vaults.length === 0) needsWrite = true;
    } catch {
      needsWrite = true;
    }
  }
  if (!needsWrite) return dendronPath;
  const vaultName = String(projectId || "notes");
  const dendContent = `version: 5\nworkspace:\n  vaults:\n    - fsPath: notes\n      name: ${vaultName}\n      visibility: public\n`;
  writeFileWithBackup(dendronPath, dendContent);
  return dendronPath;
}

export function copyDirOverwrite(srcDir, destDir) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  ensureDir(destDir);
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirOverwrite(src, dest);
      continue;
    }
    if (!entry.isFile()) continue;
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
  }
}

// backlog.fix.mirror-clone-sync-reverts-child-skill-identity: readShellIdentity,
// escapeForRegExp and substituteSourceIdentity moved to ./source-identity.mjs so sync.mjs reaches
// the SAME implementation. Two copies of one substitution rule is the defect that story closes.

// Exported for backlog.fix.skill-distribution-invariants-harness: the distribution-invariants
// harness drives THIS loop rather than reimplementing it. A test that reimplemented the
// copy+substitute would go vacuous the moment this diverged, which is the defect class the
// harness exists to eliminate. Export only — no behaviour change, and no caller is added.
export function ensureGovernorArtifacts({ projectRoot, projectId, shellRoot }) {
  // backlog.fix.shell-self-sync-skill-wipe-health-gate: same self-target guard as syncProject —
  // bootstrap's skills loop has the identical rm-then-copy shape, so it wipes a shell bootstrapped
  // from itself exactly the same way. One implementation of the identity check, imported.
  if (sameDirectory(projectRoot, shellRoot)) {
    throw new SelfSyncRefusedError(
      `refusing to bootstrap ${projectRoot} from itself — projectRoot and shellRoot are the same ` +
        `directory. Bootstrapping a shell from itself deletes its skills.`,
      { projectRoot, shellRoot, at: "ensureGovernorArtifacts" },
    );
  }
  // Copy governor prompts (overwrite — child always gets latest)
  const srcPrompts = path.join(shellRoot, ".rks", "prompts");
  if (fs.existsSync(srcPrompts)) {
    const destPrompts = path.join(projectRoot, ".rks", "prompts");
    ensureDir(destPrompts);
    for (const file of fs.readdirSync(srcPrompts)) {
      if ((file.startsWith("governor-") || file.startsWith("agent-")) && file.endsWith(".md")) {
        fs.copyFileSync(path.join(srcPrompts, file), path.join(destPrompts, file));
      }
    }
  }

  // Copy skills (overwrite — child always gets latest, with projectId substitution)
  const srcSkills = path.join(shellRoot, ".claude", "skills");
  const shellIdentity = readShellIdentity(shellRoot);
  let anySentinelSubstituted = false;
  let anyIdentitySubstituted = false;
  // Counts .md files actually inspected. The AC (f) warning must fire only when there WAS something
  // to substitute and nothing was — an empty or markdown-free skills tree is a legitimate state
  // (stripped-down fixtures do it), and warning that "the child's skills may still name the source
  // project" when there are no skills at all would be a status not sourced from an observation:
  // precisely the defect class this story removes, pointed the other way.
  let skillFilesVisited = 0;
  // The observed copy set — see writeChildSkillsManifest in sync.mjs. Appended AFTER the copy, so a
  // skill that threw on the way in is not recorded as delivered.
  const copiedSkills = [];
  if (fs.existsSync(srcSkills)) {
    const skillsExclude = loadSkillsExclude(shellRoot);
    const destSkills = path.join(projectRoot, ".claude", "skills");
    ensureDir(destSkills);
    for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
      if (!entry.isDirectory() || skillsExclude.has(entry.name)) continue;
      const srcSkill = path.join(srcSkills, entry.name);
      const destSkill = path.join(destSkills, entry.name);
      // Point-of-destruction guard — see syncProject. A symlinked dest defeats the entry guard.
      if (fs.existsSync(destSkill) && sameDirectory(srcSkill, destSkill)) {
        throw new SelfSyncRefusedError(
          `refusing to delete ${destSkill} — it is the same directory as its own copy source ${srcSkill}.`,
          { projectRoot, shellRoot, at: "skills" },
        );
      }
      if (fs.existsSync(destSkill)) fs.rmSync(destSkill, { recursive: true, force: true });
      copyDirOverwrite(srcSkill, destSkill);
      // Substitutes THE SENTINEL ONLY. __PROJECT_ID__ is the SURVIVING placeholder and must
      // never be replaced here — widening this to __PROJECT_ID__ destroys the placeholder in
      // every child. The projectId-equality exemption is DELETED: the public mirror's
      // registered id is literally "routekit-shell", so an equality guard would exempt a real
      // target and ship it an unsubstituted sentinel. Self-protection is the same-directory
      // refusal above, which throws before the copy loop.
      if (projectId) {
        // NOTE: this walk is ONE LEVEL DEEP — skill dir → *.md. publish.mjs walks recursively.
        // The asymmetry is a deferred follow-up recorded in this story; if a skill ever nests
        // markdown in a subdirectory, substitution silently misses it.
        for (const f of fs.readdirSync(destSkill).filter(n => n.endsWith(".md"))) {
          skillFilesVisited += 1;
          const fp = path.join(destSkill, f);
          const content = fs.readFileSync(fp, "utf8");
          let updated = content.replace(/__RKS_SOURCE_PROJECT__/g, projectId);
          if (updated !== content) anySentinelSubstituted = true;
          // MIRROR-CLONE PATH. The sentinel is gone; the delivered skills name the source project
          // literally. Substitute that recorded identity in the same value positions.
          if (shellIdentity.id && shellIdentity.id !== projectId) {
            const afterIdentity = substituteSourceIdentity(updated, shellIdentity.id, projectId);
            if (afterIdentity !== updated) anyIdentitySubstituted = true;
            updated = afterIdentity;
          }
          if (updated !== content) fs.writeFileSync(fp, updated);
        }
      }
      copiedSkills.push(entry.name);
    }
    writeChildSkillsManifest(projectRoot, copiedSkills);
  }

  // AC (f) — a failed identity recovery WARNS; it does not silently no-op. Returning success from a
  // skills tree this function did not change is the same "status not sourced from an observation"
  // defect the mirror-clone fix removes. Fires when NOTHING was substituted by either path.
  // shellIdentity.id === projectId is the LEGITIMATE no-op: the delivered tree already names
  // this child, because this child IS the source project. Warning there would be the same
  // false status, pointed the other way.
  if (
    projectId &&
    skillFilesVisited > 0 &&
    shellIdentity.id !== projectId &&
    !anySentinelSubstituted &&
    !anyIdentitySubstituted
  ) {
    const sought = shellIdentity.id
      ? `source identity "${shellIdentity.id}"`
      : "a source identity (absent or unreadable)";
    console.warn(
      `[rks] bootstrap: nothing was substituted in the skills delivered to "${projectId}". ` +
        `Looked for ${sought} read from ${shellIdentity.idFile}, and for the ` +
        `__RKS_SOURCE_PROJECT__ sentinel; neither appeared in ${srcSkills}. ` +
        `The child's skills may still name the source project.`,
    );
  }

  // Copy agent definitions (e.g. the restricted `governor` agent-type) so children
  // inherit the launch-time tool restriction — without this, governors launched in a
  // child would fall back to general-purpose (all tools) and the restriction would not
  // reach child projects. Overwrite — child always gets latest. Tool names are
  // mcp__rks__* (not "routekit-shell"), so no substitution is applied here.
  const srcAgents = path.join(shellRoot, ".claude", "agents");
  if (fs.existsSync(srcAgents)) {
    const destAgents = path.join(projectRoot, ".claude", "agents");
    ensureDir(destAgents);
    for (const file of fs.readdirSync(srcAgents)) {
      if (file.endsWith(".md")) {
        fs.copyFileSync(path.join(srcAgents, file), path.join(destAgents, file));
      }
    }
  }
}

/**
 * The four child files exec's scoped test runs depend on
 * (`node scripts/vitest-runner.mjs --config vitest.config.unit.mjs ...`), each as
 * [child-relative destination, shell-relative source].
 */
const VITEST_SEED_FILES = [
  // The shim — child projects may customise it.
  ["vitest.config.unit.mjs", path.join("templates", "base", "vitest.config.unit.mjs")],
  // The base config the shim re-exports, single-sourced from templates/base (canonical),
  // so the child's config chain resolves without the child authoring its own config.
  ["vitest.config.base.mjs", path.join("templates", "base", "vitest.config.base.mjs")],
  [path.join("scripts", "vitest-runner.mjs"), path.join("scripts", "vitest-runner.mjs")],
  [path.join("scripts", "lib", "spawn-managed.mjs"), path.join("scripts", "lib", "spawn-managed.mjs")],
];

/**
 * Seed the child's vitest files, NEVER overwriting. backlog.fix.upgrade-never-restores-vitest-unit-shim
 *
 * Each destination is copied from the shell ONLY when it is absent. Used by upgrade and
 * doctor (repair paths, which must never clobber a customised file — the upgrade backup
 * does not cover these files) and by ensureVitestRunner (attach).
 *
 * @returns {{ created: string[], templateMissing: string[] }} child-relative paths.
 *   `created` lists a file only once existsSync confirms it after the copy (an
 *   observation, not an intent). `templateMissing` lists each ABSENT destination whose
 *   shell source did not exist, so nothing was copied. A destination that already
 *   existed appears in neither list.
 */
export function seedVitestFiles({ projectRoot, shellRoot }) {
  const created = [];
  const templateMissing = [];
  for (const [destRel, srcRel] of VITEST_SEED_FILES) {
    const dest = path.join(projectRoot, destRel);
    if (fs.existsSync(dest)) continue;
    const src = path.join(shellRoot, srcRel);
    if (!fs.existsSync(src)) {
      templateMissing.push(destRel);
      continue;
    }
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
    if (fs.existsSync(dest)) created.push(destRel);
  }
  return { created, templateMissing };
}

/** Child-relative paths of the vitest files seedVitestFiles manages. */
export const VITEST_SEED_DESTINATIONS = VITEST_SEED_FILES.map(([destRel]) => destRel);

/**
 * Attach-time vitest scaffolding: the never-overwrite seed, then refresh the runner and
 * spawn-managed from the shell (unconditional overwrite — attach behaviour, unchanged).
 * Exported so the overwrite behaviour has in-process test coverage.
 */
export function ensureVitestRunner({ projectRoot, shellRoot }) {
  seedVitestFiles({ projectRoot, shellRoot });
  const srcRunner = path.join(shellRoot, "scripts", "vitest-runner.mjs");
  const srcSpawn = path.join(shellRoot, "scripts", "lib", "spawn-managed.mjs");
  if (fs.existsSync(srcRunner)) {
    const destScripts = path.join(projectRoot, "scripts");
    ensureDir(destScripts);
    fs.copyFileSync(srcRunner, path.join(destScripts, "vitest-runner.mjs"));
  }
  if (fs.existsSync(srcSpawn)) {
    const destLib = path.join(projectRoot, "scripts", "lib");
    ensureDir(destLib);
    fs.copyFileSync(srcSpawn, path.join(destLib, "spawn-managed.mjs"));
  }
}

function ensureHooksDir({ projectRoot, shellRoot }) {
  const hooksDir = path.join(projectRoot, ".routekit", "hooks");
  // Canonical source is packages/hooks/ — fall back to template for older installs
  const canonicalHooksDir = path.join(shellRoot, "packages", "hooks");
  const sourceHooksDir = fs.existsSync(canonicalHooksDir)
    ? canonicalHooksDir
    : path.join(shellRoot, "templates", "generic", ".routekit", "hooks");

  if (fs.existsSync(hooksDir)) {
    if (fs.existsSync(sourceHooksDir)) {
      copyDirNoOverwrite(sourceHooksDir, hooksDir);
    }
    return hooksDir;
  }

  ensureDir(hooksDir);
  if (fs.existsSync(sourceHooksDir)) {
    copyDirNoOverwrite(sourceHooksDir, hooksDir);
  }
  return hooksDir;
}

export function ensureMcpJson({ projectRoot, projectId, dev, shellRoot }) {
  const mcpPath = path.join(projectRoot, ".mcp.json");
  if (fs.existsSync(mcpPath)) return mcpPath;

  // Always point the child's rks server at the invoking shell's mcp-rks binary
  // (absolute path), matching repin-mcp's shellMcpBinary(shellRoot). The former
  // non-dev value "node_modules/@routekit/mcp-rks/bin/mcp-rks.mjs" pointed at the
  // workspace-only, UNPUBLISHED @routekit/mcp-rks package, which a fresh child's
  // `npm install` never fetches — so the child's rks MCP server died on first open
  // ("Cannot find module"). The `dev` flag no longer changes this path.
  const serverPath = path.join(shellRoot, "packages/mcp-rks/bin/mcp-rks.mjs");

  const config = {
    mcpServers: {
      rks: {
        command: "node",
        args: [serverPath],
        // backlog.feat.server-lane-policy: label the interactive client (IDE) lane; RKS_VIA_DEFAULT, never
        // RKS_VIA, so an inherited RKS_VIA=dispatch still wins.
        env: { ROUTEKIT_PROJECT_ID: projectId, ROUTEKIT_PROJECT_ROOT: projectRoot, RKS_VIA_DEFAULT: "ide" }
      }
    }
  };

  writeJSONWithBackup(mcpPath, config);
  return mcpPath;
}

// The hook manifest is the authoritative map of hook name -> { tier, path }.
// Hooks deploy into tier subdirectories (.routekit/hooks/<tier>/<name>.mjs via
// ensureHooksDir/copyDirNoOverwrite), so every settings.json registration must
// point at that tiered path. A flat ".routekit/hooks/<name>.mjs" fails to load
// ("Cannot find module"), which Claude Code treats as a non-blocking hook error
// and runs the tool unredirected — silently disabling the entire guardrail layer
// in the child. See backlog.fix.child-bash-read-boundary-bypass.
export function loadHookManifest(shellRoot) {
  if (!shellRoot) return null;
  const manifestPath = path.join(shellRoot, ".routekit", "hooks-manifest.json");
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    // Synthetic/older shellRoot without a manifest — caller degrades to flat
    // paths so `routekit project attach` does not crash. Real rks shells always
    // ship the manifest, so real children get tiered (resolvable) registrations.
    return null;
  }
}

// Rewrite flat hook command paths (.routekit/hooks/<name>.mjs) to their tiered
// manifest paths (.routekit/hooks/<tier>/<name>.mjs) in an EXISTING child's
// settings.json. Repairs children scaffolded before the tier migration, whose
// generator emitted flat paths that no longer resolve. Idempotent: an
// already-tiered command contains a "/" after "hooks/" and is left untouched.
// Preserves env, permissions, and all non-hook content. Returns true if changed.
export function migrateChildSettingsHookPaths({ settingsPath, manifest }) {
  if (!manifest) return false;
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return false; // missing or hand-broken settings — do not corrupt it
  }
  // Match only a FLAT hook file: "hooks/" immediately followed by a basename
  // with no "/" before ".mjs". Tiered paths ("hooks/read/foo.mjs") never match.
  const flatRe = /(\.routekit\/hooks\/)([^"/]+\.mjs)/g;
  let changed = false;
  const rewrite = (cmd) =>
    cmd.replace(flatRe, (m, prefix, file) => {
      const entry = manifest[file.replace(/\.mjs$/, "")];
      if (!entry || !entry.path) return m; // unknown hook — leave untouched
      const next = `${prefix}${entry.path}`;
      if (next !== m) changed = true;
      return next;
    });
  const events = settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {};
  for (const event of Object.keys(events)) {
    for (const group of Array.isArray(events[event]) ? events[event] : []) {
      for (const h of Array.isArray(group.hooks) ? group.hooks : []) {
        if (h && typeof h.command === "string") h.command = rewrite(h.command);
      }
    }
  }
  if (changed) writeJSONWithBackup(settingsPath, settings);
  return changed;
}

// ── The canonical hook REGISTRATION block ────────────────────────────────────
// backlog.fix.child-hook-registration-repair-and-audit
//
// Default egress posture written into every project's .rks/project.json.
//
// WHY THIS EXISTS. `rks_fetch_raw` is default-deny: with no `fetchRaw` block it
// refuses EVERY host. Bootstrap never wrote one, so every project ever created was
// born unable to fetch anything — and the refusal was silent, surfacing only as a
// thinner research answer. External research was quietly degraded to search
// snippets for the entire life of the tool.
//
// Posture is deliberately `allowlist`, not `open`. An earlier proposal
// (notes/research.2026.07.15.fetch-raw-default-egress-redesign.md) argued for
// flipping the global default to `open`, but that was driven by denials being
// invisible. Denials are loud now, so the pressure to widen the default is gone
// and a curated read-only list is strictly safer. This is a network egress
// default that propagates to every child project — keep it conservative.
//
// Hosts are matched EXACTLY for bare names, so subdomains must be enumerated:
// `github.com` does not cover `docs.github.com`. Redirect hops are re-validated
// against the same list, which is why objects.githubusercontent.com is present —
// raw.githubusercontent.com redirects there.
export const DEFAULT_FETCH_RAW = {
  mode: "allowlist",
  allowedHosts: [
    "code.claude.com",
    "docs.claude.com",
    "docs.anthropic.com",
    "github.com",
    "docs.github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org",
    "www.npmjs.com",
    "nodejs.org",
    "developer.mozilla.org",
    "modelcontextprotocol.io",
    "spec.modelcontextprotocol.io",
  ],
};

/**
 * Backfill the fetchRaw egress defaults into a project config, if and only if the
 * project has not already made its own choice.
 *
 * Pure and exported ON PURPOSE. The bootstrap config write has no in-process test
 * coverage — every case in tests/project-bootstrap.test.mjs is `.skip()`d — so a
 * decision buried inside attachProject would ship untested. Isolating it from all
 * I/O is what makes it assertable.
 *
 * NEVER clobbers: a project that has set `fetchRaw` owns it, including an
 * intentionally empty allowlist. Absence is the only trigger.
 *
 * @param {object} config Parsed .rks/project.json contents (possibly empty).
 * @returns {object} The config, with fetchRaw defaults added when it had none.
 */
export function withFetchRawDefaults(config) {
  const cfg = config && typeof config === "object" ? config : {};
  if (cfg.fetchRaw && typeof cfg.fetchRaw === "object") return cfg;
  return {
    ...cfg,
    fetchRaw: {
      mode: DEFAULT_FETCH_RAW.mode,
      allowedHosts: [...DEFAULT_FETCH_RAW.allowedHosts],
    },
  };
}

// THE CANONICAL LIST of MCP agent tools that register the provenance hook.
//
// Each tool gets its OWN PostToolUse matcher, never a pipe-alternated list.
// The split is kept as de-duplication, not as a harness workaround. Claude Code
// issue #33585 (closed by its author as a duplicate) claimed an `a|b|c` matcher
// binds only its first alternative; this repo ruled that out as the cause of the
// dead provenance minting (notes/backlog.z_implemented.fix.extract-agent-result-harness-shape.md:74),
// and the official hooks reference says `Edit|Write` matches either tool. Evidence:
// research.2026.12.19.hook-matcher-alternation. Do NOT re-collapse these into a
// single matcher string.
//
// This array is CANONICAL. Two static JSON files carry the same 12 names and
// cannot import from JS: .claude/settings.json and
// templates/base/.claude/settings.json. Adding or removing a name here REQUIRES
// the matching edit in both of those files. They are pinned to this list by exact
// set equality in tests/unit/posttooluse-mcp-matcher-registration.test.mjs, which
// fails and names the out-of-sync site until they match. Do not add a name here
// and "fix the test later" — the test is the only thing keeping them aligned.
export const AGENT_PROVENANCE_TOOLS = [
  "mcp__rks__rks_agent_run",
  "mcp__rks__rks_agent_research",
  "mcp__rks__rks_agent_validate_story",
  "mcp__rks__rks_agent_git",
  "mcp__rks__rks_agent_dendron",
  "mcp__rks__rks_agent_telemetry",
  "mcp__rks__rks_agent_external_research",
  "mcp__rks__rks_agent_ship",
  "mcp__rks__rks_agent_cycle_complete",
  "mcp__rks__rks_agent_story",
  "mcp__rks__rks_agent_delivery",
  "mcp__rks__rks_agent_recovery"
];

// buildHookRegistration is the ONLY producer of the PreToolUse/PostToolUse shape
// a child's .claude/settings.json carries. Both the fresh-attach generator
// (ensureClaudeSettings, below) and the repair writer (ensureHookRegistration)
// consume it, so fresh-attach output and repair output cannot diverge. It used
// to be an inline literal inside ensureClaudeSettings, reachable only from
// `attach` — that inaccessibility is why no update path could ever repair a
// child whose hooks were never registered.
//
// Emits TIERED hook paths sourced from the manifest. If the manifest is
// unavailable (synthetic/older shellRoot) it falls back to a flat path so attach
// does not crash — real shells always ship the manifest, and the child-settings
// regression guard enforces tiered paths for real builds.
//
// That flat degrade is EXPECTED to fail doctor Check 6 condition (d) in a real
// child, because a real child carries the tiered payload on disk and a flat
// .routekit/hooks/<name>.mjs does not resolve there. The asymmetry is
// deliberate: bootstrap degrades so `attach` does not hard-fail on a partially
// built shell; doctor fails CLOSED so a degraded child is never certified
// healthy. Do not "reconcile" the two policies by softening either one.
export function buildHookRegistration(manifest) {
  const hookCmd = (name) => {
    const entry = manifest && manifest[name.replace(/\.mjs$/, "")];
    if (entry && entry.path) {
      return `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${entry.path}`;
    }
    return `node "$CLAUDE_PROJECT_DIR"/.routekit/hooks/${name}`;
  };

  return {
    PreToolUse: [
      {
        matcher: "EnterPlanMode",
        hooks: [
          { type: "command", command: hookCmd("redirect-plan-to-backlog.mjs") }
        ]
      },
      {
        matcher: "Read",
        hooks: [
          { type: "command", command: hookCmd("redirect-read-to-agent.mjs") }
        ]
      },
      {
        matcher: "Grep",
        hooks: [
          { type: "command", command: hookCmd("redirect-grep-to-agent.mjs") }
        ]
      },
      {
        matcher: "Glob",
        hooks: [
          { type: "command", command: hookCmd("redirect-glob-to-agent.mjs") }
        ]
      },
      {
        matcher: "Task",
        hooks: [
          { type: "command", command: hookCmd("redirect-task-explore-to-agent.mjs") }
        ]
      },
      {
        matcher: "Read|Grep|Glob",
        hooks: [
          { type: "command", command: hookCmd("enforce-orchestration.mjs") },
          { type: "command", command: hookCmd("enforce-rag-discovery.mjs") }
        ]
      },
      {
        // backlog.fix.child-read-gating-parity: read provenance runs in a child as it does in the shell.
        matcher: "Read|Grep|Glob|Bash",
        hooks: [
          { type: "command", command: hookCmd("enforce-read-provenance.mjs") }
        ]
      },
      {
        matcher: "Edit|Write",
        hooks: [
          { type: "command", command: hookCmd("protect-system-files.mjs") }
        ]
      },
      {
        matcher: "Edit|Write",
        hooks: [
          { type: "command", command: hookCmd("enforce-targetfile-scope.mjs") },
          { type: "command", command: hookCmd("enforce-plan-scope.mjs") },
          { type: "command", command: hookCmd("enforce-dendron-note-creation.mjs") }
        ]
      },
      // backlog.fix.claude-write-tools-meet-every-write-guard: every Claude tool that can write a file meets
      // the write guards. One group per exact tool name per event; later stories join these groups.
      {
        matcher: "MultiEdit",
        hooks: [
          { type: "command", command: hookCmd("protect-system-files.mjs") },
          { type: "command", command: hookCmd("enforce-plan-scope.mjs") }
        ]
      },
      {
        matcher: "NotebookEdit",
        hooks: [
          { type: "command", command: hookCmd("protect-system-files.mjs") },
          { type: "command", command: hookCmd("enforce-plan-scope.mjs") }
        ]
      },
      {
        matcher: "mcp__rks__rks_validate_story",
        hooks: [
          { type: "command", command: hookCmd("redirect-validate-story-to-agent.mjs") }
        ]
      },
      {
        matcher: "mcp__rks__rks_git_commit|mcp__rks__rks_git_branch|mcp__rks__rks_checkout|mcp__rks__rks_git_merge|mcp__rks__rks_git_state|mcp__rks__rks_stash|mcp__rks__rks_restore|mcp__rks__rks_cherry_pick|mcp__rks__rks_tag",
        hooks: [
          { type: "command", command: hookCmd("redirect-git-tools-to-agent.mjs") }
        ]
      },
      {
        matcher: "mcp__rks__dendron_create_note|mcp__rks__dendron_edit_note|mcp__rks__dendron_read_note|mcp__rks__dendron_update_field|mcp__rks__dendron_fix_frontmatter|mcp__rks__dendron_validate_schema|mcp__rks__dendron_mark_implemented",
        hooks: [
          { type: "command", command: hookCmd("redirect-dendron-tools-to-agent.mjs") }
        ]
      },
      {
        matcher: "mcp__rks__rks_rag_query|mcp__rks__rks_kg_query",
        hooks: [
          { type: "command", command: hookCmd("redirect-rag-tools-to-agent.mjs") }
        ]
      },
      {
        matcher: "WebSearch",
        hooks: [
          { type: "command", command: hookCmd("redirect-websearch-to-agent.mjs") }
        ]
      },
      {
        matcher: "WebFetch",
        hooks: [
          { type: "command", command: hookCmd("redirect-webfetch-to-governor.mjs") }
        ]
      },
      {
        matcher: "Bash",
        hooks: [
          { type: "command", command: hookCmd("redirect-read-bash-to-agent.mjs") },
          { type: "command", command: hookCmd("block-git-during-off-rail.mjs") },
          { type: "command", command: hookCmd("enforce-git-workflow.mjs") },
          { type: "command", command: hookCmd("enforce-branch-workflow.mjs") },
          { type: "command", command: hookCmd("enforce-rag-for-search.mjs") },
          { type: "command", command: hookCmd("check-dependency-security.mjs") }
        ]
      }
    ],
    PostToolUse: [
      {
        matcher: "mcp__rks.*rag.*|mcp__rks.*orchestrator.*",
        hooks: [
          { type: "command", command: hookCmd("track-rag-results.mjs") }
        ]
      },
      ...AGENT_PROVENANCE_TOOLS.map((tool) => ({
        matcher: tool,
        hooks: [
          { type: "command", command: hookCmd("track-agent-provenance.mjs") }
        ]
      })),
      {
        matcher: "Read|Grep|Glob|Bash|WebFetch|WebSearch",
        hooks: [
          { type: "command", command: hookCmd("monitor-context.mjs") }
        ]
      },
      {
        matcher: "Edit|Write",
        hooks: [
          { type: "command", command: hookCmd("track-write-telemetry.mjs") },
          { type: "command", command: hookCmd("check-docs-sync.mjs") }
        ]
      },
      {
        matcher: "MultiEdit",
        hooks: [
          { type: "command", command: hookCmd("track-write-telemetry.mjs") }
        ]
      },
      {
        matcher: "NotebookEdit",
        hooks: [
          { type: "command", command: hookCmd("track-write-telemetry.mjs") }
        ]
      }
    ]
  };
}

/**
 * Merge the canonical hook registration into a child's settings.json.
 * backlog.fix.child-hook-registration-repair-and-audit
 *
 * `hooks` is the ONLY key rks authors in that file — everything else in it
 * (mcpServers, permissions including user-added allow/deny, env, and any key rks
 * does not know about) is user content and survives untouched, in place.
 *
 * A hand-broken (unparseable) settings.json is REFUSED, never overwritten —
 * mirroring migrateChildSettingsHookPaths. A loud failure beats a silent clobber
 * of a file we cannot read.
 *
 * An ABSENT settings.json is created carrying the registration alone. That is
 * the doctor/upgrade repair shape: attach (ensureClaudeSettings) is what emits
 * the full file with env + permissions; a fixer's job is only to make the child
 * governed, never to invent user content.
 *
 * @returns {{changed: boolean, reason: string}} reason ∈
 *   created | registered | unchanged | unparseable
 */
export function ensureHookRegistration({ settingsPath, manifest }) {
  const canonical = buildHookRegistration(manifest);

  if (!fs.existsSync(settingsPath)) {
    writeJSONWithBackup(settingsPath, { hooks: canonical });
    return { changed: true, reason: "created" };
  }

  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    return { changed: false, reason: "unparseable" };
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { changed: false, reason: "unparseable" };
  }

  // Idempotent: an already-canonical block is left byte-identical — no rewrite,
  // no backup churn, no reordering.
  if (JSON.stringify(settings.hooks) === JSON.stringify(canonical)) {
    return { changed: false, reason: "unchanged" };
  }

  // Assigning in place preserves the existing key ORDER and appends `hooks` only
  // when it was absent, so the top-level key-set difference is exactly {hooks}.
  settings.hooks = canonical;
  writeJSONWithBackup(settingsPath, settings);
  return { changed: true, reason: "registered" };
}

export function ensureClaudeSettings({ projectRoot, shellRoot }) {
  const claudeDir = path.join(projectRoot, ".claude");
  ensureDir(claudeDir);
  const settingsPath = path.join(claudeDir, "settings.json");

  const manifest = loadHookManifest(shellRoot);

  // Existing child: migrate any flat hook registrations to their tiered paths,
  // then ENSURE the canonical registration is actually present.
  //
  // backlog.fix.child-hook-registration-repair-and-audit — this branch used to
  // return right after the migration. migrateChildSettingsHookPaths only
  // rewrites command strings INSIDE an existing hooks block, so a child whose
  // settings.json had no hooks key at all got nothing written and stayed
  // permanently ungoverned, while preflight/upgrade/doctor all reported green.
  // "Never clobber the user's settings" is not the same requirement as "never
  // write anything"; ensureHookRegistration honours the first without the second.
  if (fs.existsSync(settingsPath)) {
    if (manifest) migrateChildSettingsHookPaths({ settingsPath, manifest });
    ensureHookRegistration({ settingsPath, manifest });
    // backlog.fix.child-rks-permission-allow-list — the hook writer only owns `hooks`;
    // the rks permission rules reach an existing child (including every rks_init
    // child, which arrives holding the template's settings.json) only through here.
    mergeRksPermissionAllow({
      settingsPath,
      localSettingsPath: path.join(claudeDir, "settings.local.json"),
      projectConfig: readChildProjectConfig(projectRoot),
    });
    return settingsPath;
  }

  // Fresh child: the full scaffold — env + permissions + the SAME canonical
  // registration the repair path writes.
  const settings = {
    env: {
      RKS_GUARDRAILS: "on"
    },
    // backlog.fix.child-rks-permission-allow-list — hybrid wildcard: every rks tool
    // runs unprompted, the checkpoint tools always prompt (ask outranks allow).
    permissions: {
      allow: [...CHILD_RKS_ALLOW_RULES],
      ask: [...CHILD_RKS_ASK_RULES]
    },
    hooks: buildHookRegistration(manifest)
  };

  writeJSONWithBackup(settingsPath, settings);
  return settingsPath;
}

function ensureMcpConfig({ projectRoot, preferVendored }) {
  const vscodeDir = path.join(projectRoot, ".vscode");
  ensureDir(vscodeDir);
  const mcpPath = path.join(vscodeDir, "mcp.json");
  const defaults = preferVendored ? getDefaultVendoredMcpConfig() : getDefaultWorkspaceMcpConfig();
  const applyBinding = (cfg) => {
    const next = cfg && typeof cfg === "object" ? { ...cfg } : {};
    const servers = next.servers && typeof next.servers === "object" ? { ...next.servers } : {};
    for (const [name, server] of Object.entries(servers)) {
      if (!server || typeof server !== "object") continue;
      const bound = { ...server };
      if (!bound.cwd) bound.cwd = ".";
      const existingEnv = bound.env && typeof bound.env === "object" ? bound.env : {};
      bound.env = {
        ROUTEKIT_PROJECT_ROOT: existingEnv.ROUTEKIT_PROJECT_ROOT ?? ".",
        RKS_PROJECT_ROOT: existingEnv.RKS_PROJECT_ROOT ?? ".",
        ...existingEnv,
      };
      servers[name] = bound;
    }
    next.servers = servers;
    return next;
  };
  try {
    if (!fs.existsSync(mcpPath)) {
      writeFileWithBackup(mcpPath, JSON.stringify(applyBinding(defaults), null, 2) + "\n");
    } else {
      const existing = readJSON(mcpPath, {});
      const merged = mergeMcpConfig(existing, defaults);
      writeFileWithBackup(mcpPath, JSON.stringify(applyBinding(merged), null, 2) + "\n");
    }
  } catch {
    // best-effort
  }
  return mcpPath;
}

function toTomlString(value) {
  return `"${String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function toTomlArray(values) {
  return `[${values.map(toTomlString).join(", ")}]`;
}

export function normalizeCodexServer(server, projectRoot) {
  const base = server && typeof server === "object" ? { ...server } : {};
  const env = base.env && typeof base.env === "object" ? { ...base.env } : {};
  if (!base.cwd || base.cwd === ".") base.cwd = projectRoot;
  if (env.ROUTEKIT_PROJECT_ROOT == null || env.ROUTEKIT_PROJECT_ROOT === ".") env.ROUTEKIT_PROJECT_ROOT = projectRoot;
  if (env.RKS_PROJECT_ROOT == null || env.RKS_PROJECT_ROOT === ".") env.RKS_PROJECT_ROOT = projectRoot;
  // backlog.fix.codex-config-preserves-stale-project-root: an absolute root that does not
  // realpath-resolve to projectRoot (missing, or a different directory) is stale and replaced.
  // Relative values other than "." are left alone, as in repin-mcp.mjs reconcileEnvRoots.
  const realpathOrNull = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  const want = realpathOrNull(projectRoot) ?? path.resolve(projectRoot);
  for (const key of ["ROUTEKIT_PROJECT_ROOT", "RKS_PROJECT_ROOT"]) {
    const value = env[key];
    if (typeof value !== "string" || !path.isAbsolute(value) || value === projectRoot) continue;
    if (realpathOrNull(value) === want) continue;
    env[key] = projectRoot;
  }
  base.env = env;
  return base;
}

function renderCodexConfig({ servers } = {}) {
  const lines = [];
  for (const [name, server] of Object.entries(servers || {})) {
    if (!server || typeof server !== "object") continue;
    lines.push(`[mcp_servers.${name}]`);
    if (server.command) lines.push(`command = ${toTomlString(server.command)}`);
    if (Array.isArray(server.args)) lines.push(`args = ${toTomlArray(server.args)}`);
    if (server.cwd) lines.push(`cwd = ${toTomlString(server.cwd)}`);
    lines.push("");
    const env = server.env && typeof server.env === "object" ? server.env : null;
    if (env && Object.keys(env).length) {
      lines.push(`[mcp_servers.${name}.env]`);
      for (const [key, value] of Object.entries(env)) {
        lines.push(`${key} = ${toTomlString(value)}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").replace(/\n+$/, "\n");
}

function ensureCodexConfig({ projectRoot, preferVendored }) {
  const codexDir = path.join(projectRoot, ".codex");
  ensureDir(codexDir);
  const configPath = path.join(codexDir, "config.toml");
  if (fs.existsSync(configPath)) return configPath;

  const defaults = preferVendored ? getDefaultVendoredMcpConfig() : getDefaultWorkspaceMcpConfig();
  const absProjectRoot = path.resolve(projectRoot);
  const servers = {};
  for (const [name, server] of Object.entries(defaults?.servers || {})) {
    servers[name] = normalizeCodexServer(server, absProjectRoot);
  }
  const content = renderCodexConfig({ servers });
  writeFileWithBackup(configPath, content);
  return configPath;
}

function ensureCodexShim({ projectRoot, shellRoot }) {
  const codexBinDir = path.join(projectRoot, ".codex", "bin");
  const shimPath = path.join(codexBinDir, "codex");
  if (fs.existsSync(shimPath)) return shimPath;
  const templatePath = path.join(shellRoot, "scripts", "mcp", "codex-shim.sh");
  if (!fs.existsSync(templatePath)) return shimPath;
  ensureDir(codexBinDir);
  fs.copyFileSync(templatePath, shimPath);
  fs.chmodSync(shimPath, 0o755);
  return shimPath;
}

// Exported for backlog.fix.bootstrap-child-scripts-ungoverned-verbs (behaviour test of the welcome note).
// Export only: no behaviour change, and no caller is added.
export function ensureNotes({ projectRoot, projectId, nowIso, stackTemplate, shellRoot, contentOnly = false }) {
  const notesDir = path.join(projectRoot, "notes");
  ensureDir(notesDir);

  // Always seed base template notes (how-to guides)
  try {
    const baseNotesDir = path.join(shellRoot, "templates", "base", "notes");
    if (fs.existsSync(baseNotesDir)) {
      copyDirNoOverwrite(baseNotesDir, notesDir);
    }
  } catch {
    // best-effort
  }

  if (stackTemplate?.stackId) {
    // Stack-specific notes (may override base)
    try {
      const templateRoot = path.join(shellRoot, "templates", stackTemplate.stackId);
      const seedNotesDir = path.join(templateRoot, "skeleton", "notes");
      copyDirNoOverwrite(seedNotesDir, notesDir);
    } catch {
      // best-effort
    }
  } else if (!contentOnly) {
    // Attach mode: add welcome note (simplified namespace — no project-slug prefix).
    // Skipped in content-only mode (backlog.feat.content-only-remote.init-attach-exclude): an
    // rks-written note would be client-visible content.
    const welcomeNotePath = path.join(notesDir, "welcome.md");
    if (!fs.existsSync(welcomeNotePath)) {
      const welcome = `# Welcome to ${projectId}\n\nThis repository has been attached to RouteKit as a runtime.\n\n- Project ID: ${projectId}\n- Attached: ${nowIso}\n\nTo make a change, describe it to your coding agent in this repository; RouteKit plans and builds it through a governed session.\n\nInitialize RAG with:\n\n  routekit rag init ${projectId}\n`;
      writeFileWithBackup(welcomeNotePath, welcome);
    }
  }

  return notesDir;
}

function ensureProjectMeta({ projectRoot, projectId, stackId }) {
  const routekitDir = path.join(projectRoot, "routekit");
  ensureDir(routekitDir);
  const projectJsonPath = path.join(routekitDir, "project.json");
  const existing = readJSON(projectJsonPath, {});
  const now = new Date().toISOString();
  const projectMeta = {
    ...existing,
    id: projectId,
    root: ".",
    kgFile: "routekit/kg.yaml",
    stack: stackId || existing.stack || existing.template || null,
    attached: true,
    createdAt: existing.createdAt || now,
    attachedAt: now,
  };
  writeJSONWithBackup(projectJsonPath, projectMeta);

  const registryPath = path.join(routekitDir, "registry.json");
  const registry = readJSON(registryPath, { projects: [] });
  if (!Array.isArray(registry.projects)) registry.projects = [];
  const existingIndex = registry.projects.findIndex((p) => p.id === projectId);
  const entry = { id: projectId, path: projectRoot, stack: projectMeta.stack, attached: true, addedAt: now };
  if (existingIndex >= 0) registry.projects[existingIndex] = { ...registry.projects[existingIndex], ...entry };
  else registry.projects.push(entry);
  writeJSONWithBackup(registryPath, registry);

  return { routekitDir, projectJsonPath, registryPath, projectMeta };
}

function ensureKgAndProtected({ projectRoot, projectId, stackTemplate, shellRoot }) {
  const routekitDir = path.join(projectRoot, "routekit");
  ensureDir(routekitDir);
  const kgPath = path.join(routekitDir, "kg.yaml");
  if (stackTemplate?.kgPath && fs.existsSync(path.join(shellRoot, stackTemplate.kgPath))) {
    const absKg = path.join(shellRoot, stackTemplate.kgPath);
    const kgContent = fs.readFileSync(absKg, "utf8");
    writeFileWithBackup(kgPath, kgContent.endsWith("\n") ? kgContent : kgContent + "\n");

    if (stackTemplate.protectedConfigPath && fs.existsSync(path.join(shellRoot, stackTemplate.protectedConfigPath))) {
      try {
        const absProt = path.join(shellRoot, stackTemplate.protectedConfigPath);
        const parsed = YAML.parse(fs.readFileSync(absProt, "utf8"));
        const templateConfig = normalizeProtectedConfig(parsed);
        const projectProtectedPath = path.join(projectRoot, projectProtectedRelativePath);
        let merged = templateConfig;
        if (fs.existsSync(projectProtectedPath)) {
          const existing = YAML.parse(fs.readFileSync(projectProtectedPath, "utf8"));
          merged = mergeProtectedConfigs(normalizeProtectedConfig(existing), templateConfig);
        }
        writeProjectProtectedConfig(projectRoot, merged);
      } catch {
        // best-effort
      }
    }
    return kgPath;
  }

  if (!fs.existsSync(kgPath)) {
    const kgContent = `# RouteKit KG config for ${projectId}\nname: ${projectId}\nversion: 1\nsources:\n  - name: project-files\n    type: filesystem\n    path: .\n`;
    writeFileWithBackup(kgPath, kgContent);
  }
  return kgPath;
}

function ensureRagConfig(projectRoot) {
  try {
    const { configPath } = getRagConfig(projectRoot);
    return configPath;
  } catch {
    return null;
  }
}

// Exported for backlog.fix.bootstrap-child-scripts-ungoverned-verbs (behaviour test on a temporary folder).
// Export only: no behaviour change, and no caller is added.
export function ensurePackageScripts({ projectRoot, projectId, vendored }) {
  const pkgPath = path.join(projectRoot, "package.json");
  const pkg = fs.existsSync(pkgPath) ? readJSON(pkgPath, {}) : { name: projectId, version: "1.0.0" };
  pkg.scripts = pkg.scripts || {};
  if (vendored) {
    pkg.scripts["rks:verify"] = "node tools/routekit-shell/packages/cli/bin/routekit.js project verify";
    // backlog.fix.bootstrap-child-scripts-ungoverned-verbs: no rks:plan or rks:exec script. The CLI plan
    // and exec verbs are refused (plan_ungoverned, exec_ungoverned); a story is planned and executed
    // through the Build Governor.
    pkg.scripts["rks:rag:init"] = `node tools/routekit-shell/packages/cli/bin/routekit.js rag init ${projectId}`;
    pkg.scripts["rks:rag:embed"] = `node tools/routekit-shell/packages/cli/bin/routekit.js rag embed ${projectId}`;
    pkg.scripts["rks:rag:query"] = `node tools/routekit-shell/packages/cli/bin/routekit.js rag query ${projectId}`;
  }
  writeJSONWithBackup(pkgPath, pkg);
  return pkgPath;
}

/**
 * Bootstrap a usable git workflow for a freshly-scaffolded project: git init
 * (if needed), a baseline commit of the full scaffold, creation of the
 * branch-model branches, and checkout of the working branch — so the project is
 * immediately build-ready (rks_plan requires the working branch + a baseline
 * commit) with NO manual git surgery.
 *
 * Idempotent/safe: if the directory is already a git repo WITH commits, this is
 * a no-op and never clobbers existing history (important for `attach` onto an
 * existing repo). Best-effort: a git failure is reported, not thrown, so it
 * never crashes init.
 *
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {{working?:string, integration?:string, production?:string}} args.branches
 * @param {boolean} [args.contentOnly] content-only remote mode: write the managed
 *   .git/info/exclude block AFTER `git init` and BEFORE the baseline staging, so the baseline
 *   commit holds no rks-owned path. If that write fails, NO commit is made.
 * @param {string[]} [args.extraPaths] extra root-anchored exclude entries (the seeded-note
 *   entries attachProject computes with listSeededNotePaths).
 */
export function ensureGitBootstrap({ projectRoot, branches, contentOnly = false, extraPaths = [] } = {}) {
  const root = path.resolve(projectRoot);
  const gitDir = path.join(root, ".git");
  const run = (gitArgs) => execFileSync("git", gitArgs, { cwd: root, stdio: "pipe" });

  const alreadyRepo = fs.existsSync(gitDir);
  if (alreadyRepo) {
    // Never clobber an existing repo that already has history.
    try {
      execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, stdio: "ignore" });
      return { bootstrapped: false, reason: "existing-history" };
    } catch {
      // repo exists but has no commits yet — fall through and create the baseline
    }
  }

  const production = branches?.production || "main";
  const integration = branches?.integration || production;
  const working = branches?.working || production;

  try {
    if (!alreadyRepo) run(["init"]);
    if (contentOnly) {
      // backlog.feat.content-only-remote.init-attach-exclude — the exclude block must exist
      // before the baseline staging below, or the baseline commit captures every rks-owned path.
      try {
        writeContentOnlyExclude(root, { extraPaths });
      } catch (err) {
        return { bootstrapped: false, reason: "content_only_exclude_failed", error: err?.message || String(err) };
      }
    }
    run(["add", "-A"]);
    run([
      "-c", "user.name=RouteKit",
      "-c", "user.email=routekit@local",
      "commit", "--no-verify", "-m",
      "chore: initialize project from routekit-shell template",
    ]);
    // Normalize the initial branch to the production branch name, then add the rest.
    run(["branch", "-M", production]);
    for (const b of [integration, working]) {
      if (b && b !== production) {
        try { run(["branch", b]); } catch { /* branch already exists */ }
      }
    }
    if (working && working !== production) run(["checkout", working]);
    return {
      bootstrapped: true,
      working,
      branches: Array.from(new Set([production, integration, working].filter(Boolean))),
    };
  } catch (err) {
    return { bootstrapped: false, reason: "git-error", error: err?.message || String(err) };
  }
}

/**
 * backlog.feat.attach-existing-repo-branch-check — observe whether every configured branch
 * (production, integration, working; de-duplicated) exists as a local branch, and which branch is
 * checked out. Read-only: it NEVER creates a branch (a created branch could later be pushed to a
 * client's remote, a client-visible effect the operator must choose). Never throws.
 *
 * @param {object} args
 * @param {string} args.projectRoot
 * @param {{working?:string, integration?:string, production?:string}} args.branches
 * @returns {{ configured: string[], missing: string[], current: string|null,
 *   warning?: string, error?: string }}
 *   `warning` only when `missing` is non-empty; `error` when a git invocation failed.
 */
export function checkConfiguredBranches({ projectRoot, branches } = {}) {
  const production = branches?.production || "main";
  const integration = branches?.integration || production;
  const working = branches?.working || production;
  const configured = Array.from(new Set([production, integration, working].filter(Boolean)));
  const result = { configured, missing: [], current: null };
  let root;
  try {
    root = path.resolve(projectRoot);
    result.current = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: root, stdio: "pipe", encoding: "utf8", timeout: 30_000,
    }).trim();
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    result.error = `git rev-parse --abbrev-ref HEAD failed: ${stderr || err?.message || String(err)}`;
    return result;
  }
  for (const name of configured) {
    const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], {
      cwd: root, stdio: "pipe", encoding: "utf8", timeout: 30_000,
    });
    if (r.status === 0) continue;
    // --quiet: a missing ref exits 1 with no stderr; anything else is a git failure.
    if (r.status === 1 && !r.error && !String(r.stderr || "").trim()) {
      result.missing.push(name);
      continue;
    }
    result.error = `git rev-parse --verify refs/heads/${name} failed: ` +
      `${String(r.stderr || "").trim() || r.error?.message || `exit ${r.status ?? r.signal}`}`;
    return result;
  }
  if (result.missing.length > 0) {
    const from = result.missing.includes(production) ? (result.current || "HEAD") : production;
    const create = result.missing.map((b) => `git branch ${b} ${from}`).join(" && ");
    result.warning =
      `configured branch(es) missing: ${result.missing.join(", ")} ` +
      `(configured: ${configured.join(", ")}; current branch: ${result.current}). ` +
      `rks commits and embeds expect these branches; attach does not create branches on an existing repository. ` +
      `Remediate by creating the missing branch(es) locally (${create})` +
      (configured.length > 1 ? `, or re-attach with --branch-model 2-branch.` : `.`);
  }
  return result;
}

/**
 * Attach RouteKit to a project. This is the core primitive.
 * Called by both `routekit attach` and `routekit init` (after scaffolding).
 */
// Resolve the dependency-install command for a project ecosystem. Shaped as an
// ecosystem-keyed switch so future ecosystems (python/pip, rust/cargo) slot in
// without re-architecting; only the node/npm branch is implemented now.
export function resolveInstallCommand(ecosystem) {
  switch (ecosystem) {
    case "node":
      return { cmd: "npm", args: ["install", "--no-audit", "--no-fund"] };
    // Future: case "python": return { cmd: "pip", args: ["install", "-r", "requirements.txt"] };
    //         case "rust":   return { cmd: "cargo", args: ["build"] };
    default:
      return null;
  }
}

// Detect a project's ecosystem from its on-disk manifest. A package.json marks
// a node/npm project; future manifests (requirements.txt, Cargo.toml) branch here.
export function detectEcosystem(projectRoot) {
  if (fs.existsSync(path.join(projectRoot, "package.json"))) return "node";
  return null;
}

// ---------------------------------------------------------------------------------------------
// backlog.security.gitleaks-gate-arming — the gitleaks pre-commit secret scan in children.
// One hook source (D7): the shell's own .routekit/git-hooks/pre-commit is copied into the child
// (rks-owned, overwritten when it differs). Arming runs the shell's scripts/install-git-hooks.mjs
// against the child (D11), behind an injectable seam so tests do no network I/O.
// ---------------------------------------------------------------------------------------------
export const SECRET_SCAN_HOOK_REL = ".routekit/git-hooks/pre-commit";
export const SECRET_SCAN_OVERRIDE_ENV = "RKS_ALLOW_UNSCANNED_COMMIT";
const SECRET_SCAN_ARM_TIMEOUT_MS = 180_000;
const SECRET_SCAN_KILL_GRACE_MS = 5_000;
const SECRET_SCAN_STDOUT_CAP = 1024 * 1024;

/**
 * Copy the shell's pre-commit hook into the child. Writes only when the child copy is absent or
 * differs; `written` is read back from disk after the write.
 * @returns {{ written: boolean, reason?: string, path?: string }}
 */
export function copySecretScanHook({ shellRoot, projectRoot }) {
  const src = path.join(shellRoot, ".routekit", "git-hooks", "pre-commit");
  if (!fs.existsSync(src)) return { written: false, reason: "shell_hook_missing" };
  const dest = path.join(projectRoot, ".routekit", "git-hooks", "pre-commit");
  const bytes = fs.readFileSync(src);
  if (fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes)) {
    return { written: false, reason: "unchanged", path: dest };
  }
  ensureDir(path.dirname(dest));
  fs.writeFileSync(dest, bytes);
  try {
    fs.chmodSync(dest, 0o755);
  } catch {
    // mode is advisory: the managed shim runs the hook with `sh <path>`
  }
  if (!fs.readFileSync(dest).equals(bytes)) return { written: false, reason: "verify_failed", path: dest };
  return { written: true, path: dest };
}

/** `<shell git-common-dir>/rks-tools/cache`, or null when the shell is not a git checkout. */
function shellRksToolsCacheDir(shellRoot) {
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: shellRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    }).trim();
    return common ? path.join(path.resolve(shellRoot, common), "rks-tools", "cache") : null;
  } catch {
    return null;
  }
}

/**
 * Installer command line shared by the sync and async arming paths: `[installer, ...args]`, or
 * `{ missing }` when the shell has no installer (nothing is spawned then).
 */
function secretScanInstallerArgs(shellRoot, projectRoot) {
  const installer = path.join(shellRoot, "scripts", "install-git-hooks.mjs");
  if (!fs.existsSync(installer)) return { missing: { armed: false, reason: "installer_missing", installer } };
  const args = [installer, "--project", path.resolve(projectRoot), "--json"];
  const cacheDir = shellRksToolsCacheDir(shellRoot);
  if (cacheDir) args.push("--cache-dir", cacheDir);
  return { args };
}

/** Parse the installer's stdout (JSON object on the last non-blank line); shared by both paths. */
function parseSecretScanInstallerOutput(stdout, status) {
  const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  try {
    const parsed = JSON.parse(last);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through
  }
  return {
    armed: false,
    reason: "installer_output_unparseable",
    status: status ?? null,
    stdout: String(stdout || "").slice(0, 500),
  };
}

/**
 * Default arming seam for the synchronous caller (upgradeProject): spawn
 * `<shellRoot>/scripts/install-git-hooks.mjs --project <root> --json [--cache-dir <shell rks-tools cache>]`
 * with spawnSync and a bounded timeout and return its parsed JSON result. It blocks the event loop
 * while the installer runs; attachProject uses defaultArmSecretScanAsync instead. Spawns nothing
 * when the shell has no installer. Never throws: every failure is a not-armed result with a reason.
 */
export function defaultArmSecretScan({ shellRoot, projectRoot, spawn = spawnSync, timeoutMs = SECRET_SCAN_ARM_TIMEOUT_MS } = {}) {
  const cmd = secretScanInstallerArgs(shellRoot, projectRoot);
  if (cmd.missing) return cmd.missing;
  let r;
  try {
    r = spawn(process.execPath, cmd.args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
  } catch (e) {
    return { armed: false, reason: "installer_spawn_failed", error: e?.message || String(e) };
  }
  if (r?.error) return { armed: false, reason: "installer_spawn_failed", error: r.error.message || String(r.error) };
  return parseSecretScanInstallerOutput(r?.stdout, r?.status);
}

/**
 * Non-blocking arming seam (attachProject's default; rks_init runs attachProject inside the MCP
 * server). Runs the same installer command line as defaultArmSecretScan through an async
 * child_process.spawn, kills the child when `timeoutMs` elapses, and resolves to the same result
 * shapes: installer_missing, installer_spawn_failed (a timeout reports an ETIMEDOUT error, as
 * spawnSync does), installer_output_unparseable, or the parsed JSON. Never rejects. On timeout it
 * sends SIGTERM, destroys the stdout/stderr pipes, and schedules an unref'd SIGKILL after
 * `killGraceMs` that is cancelled when the child exits. Only the last SECRET_SCAN_STDOUT_CAP bytes
 * of stdout are kept (the JSON result is the last line). The shell cache-dir lookup (a local
 * `git rev-parse`) is still synchronous.
 */
export function defaultArmSecretScanAsync({
  shellRoot,
  projectRoot,
  spawn = spawnAsync,
  timeoutMs = SECRET_SCAN_ARM_TIMEOUT_MS,
  killGraceMs = SECRET_SCAN_KILL_GRACE_MS,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      const cmd = secretScanInstallerArgs(shellRoot, projectRoot);
      if (cmd.missing) return finish(cmd.missing);
      let child;
      try {
        child = spawn(process.execPath, cmd.args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        return finish({ armed: false, reason: "installer_spawn_failed", error: e?.message || String(e) });
      }
      // Tail-preserving stdout buffer, capped at SECRET_SCAN_STDOUT_CAP bytes.
      let out = [];
      let outLen = 0;
      child?.stdout?.on?.("data", (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
        out.push(b);
        outLen += b.length;
        if (outLen > SECRET_SCAN_STDOUT_CAP) {
          const tail = Buffer.concat(out).subarray(outLen - SECRET_SCAN_STDOUT_CAP);
          out = [tail];
          outLen = tail.length;
        }
      });
      let killTimer = null;
      let exited = false;
      const clearKillTimer = () => {
        exited = true;
        if (killTimer) clearTimeout(killTimer);
        killTimer = null;
      };
      child?.on?.("exit", clearKillTimer);
      // Drain stderr so a chatty installer cannot stall on a full pipe.
      child?.stderr?.on?.("data", () => {});
      timer = setTimeout(() => {
        try {
          child?.kill?.();
        } catch {
          // already gone
        }
        // A grandchild that inherited the pipes must not keep them (and the server's handles) open.
        for (const stream of [child?.stdout, child?.stderr]) {
          try {
            stream?.destroy?.();
          } catch {
            // best effort
          }
        }
        // Escalate if the installer traps or ignores SIGTERM; cancelled on exit/close.
        if (!exited) {
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              child?.kill?.("SIGKILL");
            } catch {
              // already gone
            }
          }, killGraceMs);
          killTimer.unref?.();
        }
        finish({ armed: false, reason: "installer_spawn_failed", error: `spawnSync ${process.execPath} ETIMEDOUT` });
      }, timeoutMs);
      child?.on?.("error", (e) => finish({ armed: false, reason: "installer_spawn_failed", error: e?.message || String(e) }));
      child?.on?.("close", (code) => {
        clearKillTimer();
        finish(parseSecretScanInstallerOutput(Buffer.concat(out).toString("utf8"), code));
      });
    } catch (e) {
      finish({ armed: false, reason: "installer_spawn_failed", error: e?.message || String(e) });
    }
  });
}

/** One line, control characters (C0, DEL, C1) and the Unicode line/paragraph separators removed. */
function secretScanOneLine(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "");
}

/**
 * The warning text for a not-armed result (attach and upgrade share it).
 * backlog.fix.secret-scan-advice-project-owned-hooks: when the project owns its git hooks
 * (core_hooks_path / foreign_pre_commit) rks did not install or verify its hook there (it does not
 * inspect the project's hooks), so the warning claims no commit refusal, and upgrade cannot arm it — the
 * warning says only that (backlog.fix.secret-scan-project-owned-hooks-report-accuracy) and gives the
 * team-scan and by-hand advice instead.
 */
export function secretScanNotArmedWarning(result) {
  const reason = (result && result.reason) || "unknown";
  if (reason === "hook_file_not_executable") {
    // backlog.fix.secret-scan-installer-rks-hooks-path-executable-check: git skips a non-executable hook,
    // so commits go through unscanned (nothing refuses them), and copySecretScanHook leaves the mode
    // alone when the bytes match, so upgrade does not repair it.
    return (
      `gitleaks pre-commit secret scan NOT armed (hook_file_not_executable): ${SECRET_SCAN_HOOK_REL} is not executable, ` +
      `so git will not run it and commits are not scanned for secrets. routekit project upgrade does not change the file's mode. ` +
      `To fix, run chmod +x ${SECRET_SCAN_HOOK_REL} from the project root (on Windows, in Git Bash).`
    );
  }
  if (reason === "core_hooks_path" || reason === "foreign_pre_commit") {
    const hook = result && result.hook && typeof result.hook === "object" ? result.hook : {};
    let why;
    if (reason === "core_hooks_path") {
      why =
        typeof hook.hooksPath === "string" && hook.hooksPath
          ? `core.hooksPath is set to ${secretScanOneLine(hook.hooksPath)}`
          : "core.hooksPath points to the project's own hooks folder";
    } else {
      why =
        typeof hook.hookFile === "string" && hook.hookFile
          ? `the project's own pre-commit file ${secretScanOneLine(hook.hookFile)} is in the git hooks folder`
          : "the project's own pre-commit file is in the git hooks folder";
    }
    const unchanged = reason === "core_hooks_path" ? "core.hooksPath or those hooks" : "that file";
    // armSecretScan stops with hook_missing before it reaches the hook step, so a core_hooks_path or
    // foreign_pre_commit result implies the hook file was present; the scanner is confirmed only when
    // the result's provisioning step reports installed: true. Otherwise the by-hand command is worded
    // as needing both, and the person is pointed to preflight to confirm them.
    const scannerConfirmed = Boolean(result && result.scanner && result.scanner.installed === true);
    const byHand = scannerConfirmed
      ? `until then, scan staged changes by hand from the project root with \`sh ${SECRET_SCAN_HOOK_REL}\` (on Windows, in Git Bash).`
      : `until then, a by-hand scan from the project root with \`sh ${SECRET_SCAN_HOOK_REL}\` (on Windows, in Git Bash) ` +
        `needs the hook file and a gitleaks scanner, which this result does not confirm: check that rks's preflight ` +
        `secret_scan check finds both before relying on it.`;
    return (
      `gitleaks pre-commit secret scan NOT armed (${reason}): the project uses its own git hooks (${why}), ` +
      `so rks did not install or verify its pre-commit hook there. rks did not check whether the project's own hooks or CI ` +
      `scan for secrets. routekit project upgrade will not turn the scan on, and rks will not change ${unchanged}. ` +
      `Ask the team to add a secret scan to their own hooks or CI; ${byHand}`
    );
  }
  return (
    `gitleaks pre-commit secret scan NOT armed (${reason}). Commits may be refused by the hook until ` +
    `a scanner is provisioned (routekit project upgrade); to commit without a scan set ${SECRET_SCAN_OVERRIDE_ENV}=1.`
  );
}

// Install a freshly-scaffolded child's declared deps so it runs hands-free (no
// manual `npm install`). Bounded + best-effort + NON-FATAL, mirroring the P0
// install in packages/mcp-rks/src/server/exec.mjs: a failed/slow/throwing
// install warns and lets the scaffold succeed — it never aborts project
// creation. node/npm only for now (the resolver is ecosystem-shaped for later).
// `spawn` is injectable for tests; it defaults to spawnSync.
export function runDependencyInstall(projectRoot, { spawn = spawnSync } = {}) {
  const installCmd = resolveInstallCommand(detectEcosystem(projectRoot));
  if (!installCmd) return { ran: false };
  try {
    const r = spawn(installCmd.cmd, installCmd.args, {
      cwd: projectRoot,
      timeout: 180000,
      encoding: "utf8",
    });
    if (r.status !== 0) {
      console.warn(
        `[rks.attach] ${installCmd.cmd} ${installCmd.args.join(" ")} exited ` +
          `${r.status ?? "(timeout/signal)"} — scaffolding succeeded; ` +
          `run it manually in the project if its deps are needed.`,
      );
      return { ran: true, ok: false };
    }
    return { ran: true, ok: true };
  } catch (e) {
    console.warn(
      `[rks.attach] dependency install failed to spawn: ${e?.message} — ` +
        `scaffolding succeeded; run it manually in the project.`,
    );
    return { ran: true, ok: false, threw: true };
  }
}

// Async twin of runDependencyInstall (backlog.fix.attach-dependency-install-nonblocking).
// attachProject awaits this inside the MCP server (rks_init), so the install must not block
// the event loop. Same four result shapes and the same console.warn wording as the sync
// function, and the returned promise never rejects. Output is discarded (stdio "ignore"), so
// nothing is buffered.
// Timeout (backlog.fix.attach-dependency-install-timeout-waits-for-exit): after timeoutMs it
// sends SIGTERM (child.kill()) and logs the "(timeout/signal)" warning, as the sync path does.
// If no exit/close is observed within killGraceMs it sends SIGKILL. When exit/close is then
// observed it resolves { ran: true, ok: false }. If none is observed one more killGraceMs after
// SIGKILL, a bounded fallback logs a separate warning (exit not observed, the install may still
// be running) and resolves { ran: true, ok: false, exitObserved: false }; only that result
// carries exitObserved. So after a timeout it resolves only once the exit is observed or the
// fallback fires. The escalation timers are unref'd and every timer is cleared on settle.
// `spawn` and `killGraceMs` are injectable for tests; spawn defaults to child_process.spawn.
export function runDependencyInstallAsync(
  projectRoot,
  { spawn = spawnAsync, timeoutMs = 180000, killGraceMs = SECRET_SCAN_KILL_GRACE_MS } = {},
) {
  return new Promise((resolve) => {
    let installCmd = null;
    let settled = false;
    let timer = null;
    // backlog.fix.attach-dependency-install-timeout-waits-for-exit: once the timeout fires the
    // promise resolves only when the child's exit/close is observed (SIGTERM, then SIGKILL after
    // killGraceMs), or one more killGraceMs after SIGKILL so it can never hang. Escalation timers
    // are unref'd and every timer is cleared on settle.
    let timedOut = false;
    let graceTimer = null;
    let fallbackTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve(result);
    };
    const warnExit = (status) => {
      console.warn(
        `[rks.attach] ${installCmd.cmd} ${installCmd.args.join(" ")} exited ` +
          `${status ?? "(timeout/signal)"} — scaffolding succeeded; ` +
          `run it manually in the project if its deps are needed.`,
      );
    };
    const warnThrow = (e) => {
      console.warn(
        `[rks.attach] dependency install failed to spawn: ${e?.message} — ` +
          `scaffolding succeeded; run it manually in the project.`,
      );
    };
    try {
      installCmd = resolveInstallCommand(detectEcosystem(projectRoot));
      if (!installCmd) {
        finish({ ran: false });
        return;
      }
      const child = spawn(installCmd.cmd, installCmd.args, {
        cwd: projectRoot,
        stdio: "ignore",
      });
      const onDone = (code) => {
        if (settled) return;
        if (timedOut) {
          // The timeout warning was already logged; the child is now gone.
          finish({ ran: true, ok: false });
          return;
        }
        if (code !== 0) {
          warnExit(code);
          finish({ ran: true, ok: false });
          return;
        }
        finish({ ran: true, ok: true });
      };
      child.on("error", (e) => {
        if (settled) return;
        // After the timeout an error (e.g. a failed kill) is not an exit: keep waiting for
        // exit/close, the SIGKILL escalation, or the bounded fallback.
        if (timedOut) return;
        warnThrow(e);
        finish({ ran: true, ok: false, threw: true });
      });
      child.on("exit", onDone);
      child.on("close", onDone);
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try {
          child.kill();
        } catch {
          // best-effort: escalation and the bounded fallback below still apply
        }
        warnExit(null);
        graceTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill("SIGKILL");
          } catch {
            // best-effort: the bounded fallback below still resolves
          }
          fallbackTimer = setTimeout(() => {
            if (settled) return;
            // No exit/close was observed even after SIGKILL: the child may still be running.
            // Say so, and mark the result, rather than report it like an observed exit.
            console.warn(
              `[rks.attach] ${installCmd.cmd} ${installCmd.args.join(" ")}: exit not observed ` +
                `${killGraceMs} ms after SIGKILL — the install process may still be running; ` +
                `attach is continuing without it.`,
            );
            finish({ ran: true, ok: false, exitObserved: false });
          }, killGraceMs);
          fallbackTimer.unref?.();
        }, killGraceMs);
        graceTimer.unref?.();
      }, timeoutMs);
    } catch (e) {
      if (settled) return;
      warnThrow(e);
      finish({ ran: true, ok: false, threw: true });
    }
  });
}

/**
 * backlog.feat.detect-project-test-runner — attach's store step, run after the baseline commit.
 * Stores the record only when `git check-ignore -q` exits 0 (ignored). Exit 1 is "not ignored"
 * (stored.reason not_ignored). Any other failure (no repository, git missing, a timeout) is NOT
 * folded into "not ignored": stored.reason is check_ignore_failed with the error. The call is
 * bounded by the same 30 s timeout as the other git calls in this file. Mutates and returns the
 * detectAndStoreTestRunner outcome; a failed detection (ok false) is returned unchanged.
 */
export function storeTestRunnerIfIgnored(projectRoot, testRunner, { exec = execFileSync, write = writeTestRunnerRecord } = {}) {
  if (!testRunner?.ok) return testRunner;
  let ignoreCheck;
  try {
    exec("git", ["check-ignore", "-q", "--", TEST_RUNNER_RECORD_REL], { cwd: projectRoot, stdio: "ignore", timeout: 30_000 });
    ignoreCheck = { ignored: true };
  } catch (err) {
    ignoreCheck = err?.status === 1
      ? { ignored: false, reason: "not_ignored" }
      : { ignored: false, reason: "check_ignore_failed", error: err?.message || String(err) };
  }
  if (ignoreCheck.ignored) {
    testRunner.stored = write(projectRoot, testRunner.result);
    if (!testRunner.stored.written) {
      testRunner.lines.push(`The test runner result was not stored: ${testRunner.stored.error || "unknown reason"}`);
    }
  } else if (ignoreCheck.reason === "not_ignored") {
    testRunner.stored = { written: false, path: TEST_RUNNER_RECORD_REL, reason: "not_ignored" };
    testRunner.lines.push(`The test runner result was not stored: ${TEST_RUNNER_RECORD_REL} is not git-ignored in this project. The next upgrade or doctor run adds the ignore rule and stores it.`);
  } else {
    testRunner.stored = { written: false, path: TEST_RUNNER_RECORD_REL, reason: "check_ignore_failed", error: ignoreCheck.error };
    testRunner.lines.push(`The test runner result was not stored: could not check whether ${TEST_RUNNER_RECORD_REL} is git-ignored (${ignoreCheck.error}).`);
  }
  return testRunner;
}

export async function attachProject({
  shellRoot,
  projectRoot,
  projectId,
  stackId = null,
  stackTemplate = null,
  vendor = null,
  vendorRef = "main",
  vendorRemote = null,
  gitInit = false,
  yes = false,
  dev = false,
  branchModel = "3-branch",
  contentOnly = false,
  // Test seam (backlog.feat.content-only-remote.init-attach-exclude): the dependency install.
  // Defaults to the real installer, so every existing caller behaves exactly as before.
  installDependencies = runDependencyInstallAsync,
  // Test seam (backlog.feat.content-only-remote.exclude-dendron-runtime): the vault-root lookup.
  // Defaults to the real helper, which runs git itself (never through an injected git runner).
  lookupVaultRootExcludes = listVaultRootExcludes,
  // Test seam (backlog.fix.content-only-child-never-writes-root-claude-md): the tracked-file lookup
  // for the root CLAUDE.md and AGENTS.md. Defaults to the real helper, which runs git itself.
  lookupRootInstructionExcludes = listRootInstructionExcludes,
  // Test seam (backlog.security.gitleaks-gate-arming): arm the gitleaks pre-commit secret scan.
  // Called once with the absolute child root after the git bootstrap. Defaults to spawning the
  // shell's scripts/install-git-hooks.mjs (defaultArmSecretScan).
  armSecretScan = null,
} = {}) {
  if (!shellRoot) throw new Error("shellRoot is required");
  if (!projectRoot) throw new Error("projectRoot is required");
  if (!projectId) throw new Error("projectId is required");

  const absProjectRoot = path.resolve(projectRoot);
  const nowIso = new Date().toISOString();

  // Content-only remote mode: the option, OR the posture already recorded on disk, so a
  // re-attach without --content-only never silently drops it. readContentOnly writes nothing.
  const effectiveContentOnly = Boolean(contentOnly) || readContentOnly(absProjectRoot);

  // Vendoring copies (or subtree-COMMITS) rks source into the child; an exclude entry cannot
  // undo a commit. Refused outright, BEFORE the first write (ensureProjectMeta below).
  if (effectiveContentOnly && vendor) {
    const err = new Error(
      `${CONTENT_ONLY_VENDOR_CONFLICT}: --content-only cannot be combined with --vendor ` +
        `(vendor mode '${vendor}' writes rks source into tools/routekit-shell, and subtree mode commits it). ` +
        `Nothing was written.`,
    );
    err.code = CONTENT_ONLY_VENDOR_CONFLICT;
    throw err;
  }

  const meta = ensureProjectMeta({ projectRoot: absProjectRoot, projectId, stackId });

  // Write branch config into .rks/project.json (the canonical config loadProjectContext reads)
  const baseBranch = branchModel === "2-branch" ? "main" : "dev";
  const branches = branchModel === "3-branch"
    ? { working: "dev", integration: "staging", production: "main" }
    : { working: "main", integration: "main", production: "main" };
  const rksDir = path.join(absProjectRoot, ".rks");
  ensureDir(rksDir);
  const rksProjectJsonPath = path.join(rksDir, "project.json");
  // Stamp the ACTUAL shell release version (not the frozen "0.1.0" literal) so
  // `routekit project upgrade` can compute a real from→to jump. "0.1.0" is the
  // UNSTAMPED sentinel, used only if the shell version can't be read.
  const currentRksVersion = readRksVersion(shellRoot);
  // backlog.feat.content-only-remote.offrail-disabled — content-only implies off-rail disabled.
  // The warning is built from the OBSERVED previous offRail value and surfaced in the result's
  // contentOnly.warnings when an existing value other than enabled:false was overridden.
  let offRailOverride = null;
  const forceOffRail = (json) => {
    const applied = applyContentOnlyOffRail(json);
    if (applied.changed && applied.previous !== undefined) {
      offRailOverride =
        `.rks/project.json offRail was ${JSON.stringify(applied.previous)}; forced to ` +
        `${JSON.stringify(applied.json.offRail)} (content-only projects have off-rail disabled).`;
    }
    return applied.json;
  };
  try {
    // NOTE: readJSON swallows ENOENT and returns its fallback, so this branch runs
    // for BRAND-NEW projects too — the catch below is effectively dead for the
    // fresh case. `routekit project init` also writes .rks/project.json (via
    // init-stack.js) before attachProject ever runs. This is therefore the ONLY
    // path that both births new children and repairs dormant ones, which is why
    // the fetchRaw backfill must live here. Wiring only the catch would fix nobody.
    const rksJson = withFetchRawDefaults(readJSON(rksProjectJsonPath, {}));
    rksJson.baseBranch = baseBranch;
    rksJson.branches = branches;
    // Advance the stamp on re-attach — but never clobber a real version with the
    // sentinel if the read failed.
    if (currentRksVersion) rksJson.rksVersion = currentRksVersion;
    // Persist the content-only posture; every later reader (upgrade, the MCP server) reads disk.
    if (effectiveContentOnly) {
      const vcs = rksJson.vcs && typeof rksJson.vcs === "object" ? rksJson.vcs : {};
      rksJson.vcs = { ...vcs, contentOnly: true };
    }
    writeJSONWithBackup(rksProjectJsonPath, effectiveContentOnly ? forceOffRail(rksJson) : rksJson);
  } catch {
    // .rks/project.json doesn't exist yet — create it
    const created = withFetchRawDefaults({
      id: projectId,
      rksVersion: currentRksVersion || "0.1.0",
      kgFile: "routekit/kg.yaml",
      baseBranch,
      branches,
      ...(effectiveContentOnly ? { vcs: { contentOnly: true } } : {}),
    });
    writeJSONWithBackup(rksProjectJsonPath, effectiveContentOnly ? forceOffRail(created) : created);
  }

  upsertProject(
    {
      id: projectId,
      stack: meta.projectMeta.stack,
      root: absProjectRoot,
      path: absProjectRoot,
      attached: true,
      addedAt: nowIso,
      branches,
    },
    shellRoot
  );

  const kgPath = ensureKgAndProtected({ projectRoot: absProjectRoot, projectId, stackTemplate, shellRoot });
  const notesDir = ensureNotes({
    projectRoot: absProjectRoot,
    projectId,
    nowIso,
    stackTemplate,
    shellRoot,
    contentOnly: effectiveContentOnly,
  });
  const dendronPath = ensureDendronYml({ projectRoot: absProjectRoot, projectId });

  const mcpJsonPath = ensureMcpJson({ projectRoot: absProjectRoot, projectId, dev, shellRoot });
  // backlog.feat.cursor-mcp-json-provisioning: Cursor reads .cursor/mcp.json, not .mcp.json.
  let cursorMcpJson;
  try {
    cursorMcpJson = ensureCursorMcpJson({ projectRoot: absProjectRoot, projectId, shellRoot });
  } catch (e) {
    cursorMcpJson = { status: "error", path: path.join(absProjectRoot, CURSOR_MCP_REL), error: e?.message || String(e) };
  }
  // backlog.feat.cursor-mcp-tool-hooks: the rks MCP hooks for Cursor (beforeMCPExecution), derived from
  // the same manifest ensureClaudeSettings registers, so the Claude and Cursor registrations cannot drift.
  let cursorHooks;
  try {
    cursorHooks = ensureCursorHooks({
      projectRoot: absProjectRoot,
      claudeHooks: buildHookRegistration(loadHookManifest(shellRoot)),
    });
  } catch (e) {
    cursorHooks = { status: "error", path: path.join(absProjectRoot, CURSOR_HOOKS_REL), error: e?.message || String(e) };
  }
  // Note: ensureMcpConfig (.vscode/mcp.json) intentionally removed — it conflicts
  // with .mcp.json and causes Claude Code MCP connection failures in child projects.
  const claudeSettingsPath = ensureClaudeSettings({ projectRoot: absProjectRoot, shellRoot });
  const preferVendored = true;
  const codexConfigPath = ensureCodexConfig({ projectRoot: absProjectRoot, preferVendored });
  const codexShimPath = ensureCodexShim({ projectRoot: absProjectRoot, shellRoot });
  const ragConfigPath = ensureRagConfig(absProjectRoot);

  let vendorResult = null;
  const destRel = path.join("tools", "routekit-shell");
  if (vendor === "copy") {
    vendorResult = await vendorViaCopy({ shellRoot, projectRoot: absProjectRoot, destRel, yes });
  } else if (vendor === "subtree") {
    vendorResult = await vendorViaSubtree({
      shellRoot,
      projectRoot: absProjectRoot,
      destRel,
      remoteName: "routekit-shell",
      remoteUrl: vendorRemote,
      ref: vendorRef,
      gitInit,
    });
  }

  // Content-only: no rks:* scripts (and no package.json created) — package.json is client content.
  if (!effectiveContentOnly) {
    ensurePackageScripts({ projectRoot: absProjectRoot, projectId, vendored: Boolean(vendorResult?.ok) });
  }

  // Basic project health: ensure notes isn't empty for generic projects (template may seed already).
  // Skipped in content-only mode: an rks-written welcome note would be client-visible content.
  if (!effectiveContentOnly) {
    try {
      const matches = globSync("**/*.md", { cwd: notesDir, nodir: true, dot: true });
      if (!matches.length) {
        const fallback = path.join(notesDir, "welcome.md");
        if (!fs.existsSync(fallback)) writeFileWithBackup(fallback, `# ${projectId}\n`);
      }
    } catch {
      // ignore
    }
  }

  // Write needsOnboarding flag for interview flow
  const routekitStateDir = path.join(absProjectRoot, ".routekit");
  ensureDir(routekitStateDir);
  const statePath = path.join(routekitStateDir, "state.json");
  if (!fs.existsSync(statePath)) {
    writeJSONWithBackup(statePath, { needsOnboarding: true });
  }

  // Seed .gitignore from base template (don't overwrite existing). Content-only mode seeds none:
  // .gitignore is client content; rks paths are kept out by .git/info/exclude instead. The guard
  // is kept verbatim inside an outer gate (pinned by scaffold-child-tree-clean.test.mjs).
  if (!effectiveContentOnly) {
    const gitignoreDest = path.join(absProjectRoot, ".gitignore");
    if (!fs.existsSync(gitignoreDest)) {
      const gitignoreSrc = path.join(shellRoot, "templates", "base", ".gitignore");
      if (fs.existsSync(gitignoreSrc)) {
        fs.copyFileSync(gitignoreSrc, gitignoreDest);
      }
    }
  }

  // rks never writes a child's root CLAUDE.md. Every child gets its rks Dispatcher rules in
  // .claude/rules/rks-dispatcher.md (backlog.fix.content-only-child-never-writes-root-claude-md for
  // content-only children; backlog.feat.every-child-dispatcher-rules-in-claude-rules for every other
  // child). An existing root CLAUDE.md is left byte-identical. An rks shell checkout gets no rules file.
  let rksDispatcherRules = null;
  if (!effectiveContentOnly && (isRksShellRoot(absProjectRoot) || sameDirectory(absProjectRoot, shellRoot))) {
    rksDispatcherRules = {
      status: "not_applicable",
      path: ".claude/rules/rks-dispatcher.md",
      written: false,
      reason: RKS_SHELL_NOT_APPLICABLE_REASON,
    };
  } else {
    try {
      rksDispatcherRules = refreshRksDispatcherRules({ projectRoot: absProjectRoot, projectId, shellRoot });
    } catch (e) {
      rksDispatcherRules = { status: "error", path: ".claude/rules/rks-dispatcher.md", written: false, error: e?.message || String(e) };
    }
  }

  // backlog.feat.cursor-dispatcher-rules: the same rules as an always-applied Cursor project rule.
  let rksCursorRules = null;
  if (rksDispatcherRules?.status === "not_applicable") {
    rksCursorRules = { status: "not_applicable", path: RKS_CURSOR_RULES_REL, written: false, reason: RKS_SHELL_NOT_APPLICABLE_REASON };
  } else {
    try {
      rksCursorRules = refreshRksCursorRules({ projectRoot: absProjectRoot, projectId, shellRoot });
    } catch (e) {
      rksCursorRules = { status: "error", path: RKS_CURSOR_RULES_REL, written: false, error: e?.message || String(e) };
    }
  }

  // Seed hooks from template — hooks are the enforcement layer
  const hooksDir = ensureHooksDir({ projectRoot: absProjectRoot, shellRoot });

  // Refresh the vendored hook-lib closure on re-attach. ensureHooksDir uses
  // copyDirNoOverwrite, which seeds packages/hooks/lib/ into FRESH children but
  // SKIPS files that already exist — so a re-attach would keep a stale lib/. The
  // deployed read/system hooks statically import this closure (../lib/…), so it
  // must track the shell's current copy. Overwrite it from the canonical source.
  const shellHookLibDir = path.join(shellRoot, "packages", "hooks", "lib");
  if (fs.existsSync(shellHookLibDir)) {
    copyDirOverwrite(shellHookLibDir, path.join(hooksDir, "lib"));
  }

  // Seed governor prompts and skills — required for Governors to function
  ensureGovernorArtifacts({ projectRoot: absProjectRoot, projectId, shellRoot });

  // backlog.feat.detect-project-test-runner — find the project's test runner BEFORE any vitest
  // seeding. Reads the project's own files only; a failure is on the result, never thrown.
  // write: false — the record is stored only after the baseline commit (see below).
  const testRunner = detectAndStoreTestRunner(absProjectRoot, { write: false });

  // Seed vitest runner scripts — required for rks exec test runs
  ensureVitestRunner({ projectRoot: absProjectRoot, shellRoot });

  // Seed .routekit policy files from template (don't overwrite existing)
  const templateRoutekitDir = path.join(shellRoot, "templates", "generic", ".routekit");
  const destRoutekitDir = path.join(absProjectRoot, ".routekit");
  if (fs.existsSync(templateRoutekitDir)) {
    const policyFiles = fs.readdirSync(templateRoutekitDir).filter(f => f.endsWith(".yaml"));
    for (const file of policyFiles) {
      const dest = path.join(destRoutekitDir, file);
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(path.join(templateRoutekitDir, file), dest);
      }
    }
  }

  // backlog.security.gitleaks-gate-arming — copy the shell's pre-commit hook BEFORE the baseline
  // commit, so a fresh child tracks it from its first commit. A failure is reported, never thrown.
  let secretScanHook;
  try {
    secretScanHook = copySecretScanHook({ shellRoot, projectRoot: absProjectRoot });
  } catch (e) {
    secretScanHook = { written: false, reason: "copy_failed", error: e?.message || String(e) };
  }

  // Write branch-policy.yaml matching the chosen branchModel
  const branchPolicyPath = path.join(destRoutekitDir, "branch-policy.yaml");
  if (branchModel === "2-branch") {
    const policy = `# Branch workflow policy — 2-branch model
# feature/* → main

base_branch: main
protected_branches:
  - main
feature_branch_pattern: "^(feature|fix|refactor|docs|chore|rks)/.+"
require_tests_before_merge: true
block_direct_commits_to:
  - main
block_merge_to_main: true
exempt_branches: []
`;
    writeFileWithBackup(branchPolicyPath, policy);
  } else {
    const policy = `# Branch workflow policy — 3-branch model
# feature/* → dev → main

base_branch: dev
protected_branches:
  - main
  - dev
feature_branch_pattern: "^(feature|fix|refactor|docs|chore|rks)/.+"
require_tests_before_merge: true
block_direct_commits_to:
  - main
  - dev
block_merge_to_main: true
exempt_branches: []
`;
    writeFileWithBackup(branchPolicyPath, policy);
  }

  // Bootstrap a usable git workflow LAST (after all scaffolding) so the baseline
  // commit captures the full tree and the project is immediately build-ready —
  // git repo on the working branch with a clean baseline and the branch model.
  // Content-only: the seeded-note exclude entries are computed ONCE and shared by the exclude
  // block (fresh and existing-history paths), the pre-push hook and the tracked-path audit.
  // The vault root notes are excluded only when the project's own repository does not track them;
  // the lookup runs BEFORE ensureGitBootstrap, and on a fresh init (no .git yet) returns both.
  let vaultRootError = null;
  let rootInstructionError = null;
  let contentOnlyExtraPaths = [];
  if (effectiveContentOnly) {
    const seeded = listSeededNotePaths({ shellRoot, stackId: stackTemplate?.stackId ?? stackId ?? null });
    let vaultRoot;
    try {
      vaultRoot = lookupVaultRootExcludes(absProjectRoot) || { entries: [] };
    } catch (e) {
      vaultRoot = { entries: [], error: e?.message || String(e) };
    }
    if (vaultRoot.error) vaultRootError = String(vaultRoot.error);
    // The root CLAUDE.md / AGENTS.md: excluded only when the child's own repository does not track them.
    const rootInstr = runEntryLookup(lookupRootInstructionExcludes, absProjectRoot);
    if (rootInstr.error) rootInstructionError = rootInstr.error;
    contentOnlyExtraPaths = composeContentOnlyExtraPaths(
      seeded,
      vaultRoot.error ? [] : vaultRoot.entries,
      rootInstr.error ? [] : rootInstr.entries,
    );
  }
  const gitBootstrap = ensureGitBootstrap({
    projectRoot: absProjectRoot,
    branches,
    contentOnly: effectiveContentOnly,
    extraPaths: contentOnlyExtraPaths,
  });

  // backlog.feat.detect-project-test-runner — store the test runner record only now, AFTER the
  // baseline commit, and only when git ignores its path, so it never enters a commit or dirties the
  // tree. A child whose .gitignore lacks the rule gets it at its next upgrade or doctor run.
  storeTestRunnerIfIgnored(absProjectRoot, testRunner);

  // backlog.feat.attach-existing-repo-branch-check — on a repo with history ensureGitBootstrap
  // returns early and creates nothing, so a configured branch (e.g. the 3-branch `dev`) may not
  // exist; dendron commits and rks_rag_embed would then fail with no attach-time signal. Observe
  // and warn (advisory: `ok` is unchanged); NEVER create a branch here. Runs on the fresh path too.
  const branchCheck = checkConfiguredBranches({ projectRoot: absProjectRoot, branches });
  if (branchCheck.warning) console.warn(`[rks.attach] ${branchCheck.warning}`);

  // The guards run on BOTH paths: a fresh bootstrap (the block was written before the baseline
  // staging; this refresh is idempotent) and an existing clone with history (ensureGitBootstrap
  // returned early, so this is where the block and the hook land).
  // The rules-file warning, for every child (backlog.feat.every-child-dispatcher-rules-in-claude-rules):
  // returned top-level as rksDispatcherRulesWarning. A content-only child prints it with its other
  // contentOnly warnings below; an ordinary child prints it here, once.
  const rulesWarning = rksDispatcherRules?.status === "error"
    ? `.claude/rules/rks-dispatcher.md not written (${rksDispatcherRules.error}).`
    : rksDispatcherRulesWarning(rksDispatcherRules?.status);
  if (!effectiveContentOnly && rulesWarning) console.warn(`[rks.attach] ${rulesWarning}`);
  // backlog.feat.cursor-mcp-json-provisioning (R9): a .cursor/mcp.json attach could not provision is
  // returned, printed once for an ordinary child, and listed with a content-only child's warnings.
  const cursorMcpJsonWarning = cursorMcpJson?.status === "error"
    ? `${CURSOR_MCP_REL} not provisioned (${cursorMcpJson.error}).`
    : cursorMcpJson?.status === "unparseable"
      ? `${CURSOR_MCP_REL} not provisioned: the existing file is not a JSON object with an mcpServers object, so the rks server entry was not added.`
      : null;
  if (!effectiveContentOnly && cursorMcpJsonWarning) console.warn(`[rks.attach] ${cursorMcpJsonWarning}`);
  // backlog.feat.cursor-mcp-tool-hooks (R9): a .cursor/hooks.json attach could not provision is returned,
  // printed once for an ordinary child, and listed with a content-only child's warnings.
  const cursorHooksWarning = cursorHooks?.status === "error"
    ? `${CURSOR_HOOKS_REL} not provisioned (${cursorHooks.error}), so the rks MCP hooks do not run under Cursor.`
    : cursorHooks?.status === "invalid"
      ? `${CURSOR_HOOKS_REL} not provisioned: the existing file is not a JSON object whose hooks are arrays, so the rks MCP hooks were not added (file left untouched).`
      : null;
  if (!effectiveContentOnly && cursorHooksWarning) console.warn(`[rks.attach] ${cursorHooksWarning}`);

  // backlog.feat.cursor-dispatcher-rules (R9): a Cursor rule attach could not write, or could not
  // verify, is returned, printed once for an ordinary child, and listed with a content-only child's warnings.
  const cursorRulesWarning = rksCursorRules?.status === "error"
    ? `${RKS_CURSOR_RULES_REL} not written (${rksCursorRules.error}).`
    : rksCursorRules?.status === "write_unverified"
      ? `${RKS_CURSOR_RULES_REL} write could not be verified: the read-back differs from what was written.`
      : null;
  if (!effectiveContentOnly && cursorRulesWarning) console.warn(`[rks.attach] ${cursorRulesWarning}`);

  let contentOnlyResult = null;
  if (effectiveContentOnly) {
    const guards = applyContentOnlyGuards(absProjectRoot, { extraPaths: contentOnlyExtraPaths });
    // Report only: say when the managed hook is not the one git really runs.
    const prePushWarning = contentOnlyPrePushWarning(
      inspectContentOnlyPrePush(absProjectRoot, { extraPaths: contentOnlyExtraPaths }),
    );
    contentOnlyResult = {
      exclude: guards.exclude,
      prePush: guards.prePush,
      alreadyTracked: guards.alreadyTracked,
      rksDispatcherRules,
      warnings: [
        ...guards.warnings,
        ...(offRailOverride ? [offRailOverride] : []),
        ...(vaultRootError !== null ? [vaultRootLookupWarning(vaultRootError)] : []),
        ...(rootInstructionError !== null ? [rootInstructionLookupWarning(rootInstructionError)] : []),
        ...(rulesWarning ? [rulesWarning] : []),
        ...(cursorMcpJsonWarning ? [cursorMcpJsonWarning] : []),
        ...(cursorHooksWarning ? [cursorHooksWarning] : []),
        ...(cursorRulesWarning ? [cursorRulesWarning] : []),
        ...(prePushWarning !== null ? [prePushWarning] : []),
      ],
    };
    for (const w of contentOnlyResult.warnings) console.warn(`[rks.attach] ${w}`);
  }

  // backlog.feat.content-only-remote.attach-outcome-reporting — content-only mode exists to keep
  // rks-owned paths out of the client's history; when the exclude block was not written, that
  // guarantee is absent, so the result is derived from the observed outcome (the fresh-bootstrap
  // reason, or the guards' exclude.ok) rather than reported as success. The guards above still
  // ran (the pre-push hook is protective on its own) and their result is returned below.
  let contentOnlyError = null;
  if (effectiveContentOnly) {
    if (gitBootstrap?.reason === "content_only_exclude_failed") {
      contentOnlyError = `content_only_exclude_failed: ${gitBootstrap.error || "exclude block not written"}`;
    } else if (contentOnlyResult?.exclude?.ok !== true) {
      contentOnlyError =
        `content_only_exclude_failed: ${contentOnlyResult?.exclude?.error || "exclude block not written"}`;
    }
  }

  // backlog.security.gitleaks-gate-arming — arm the gitleaks pre-commit secret scan AFTER the git
  // bootstrap (a repository now exists). The seam's result object is returned unchanged as
  // secretScan; a not-armed or throwing seam is a warning and never fails the attach. No commit
  // runs inside attachProject after this point (the baseline commit is in ensureGitBootstrap).
  const armImpl = typeof armSecretScan === "function"
    ? armSecretScan
    : (root) => defaultArmSecretScanAsync({ shellRoot, projectRoot: root });
  let secretScan;
  try {
    secretScan = await armImpl(absProjectRoot);
    if (!secretScan || typeof secretScan !== "object") {
      secretScan = { armed: false, reason: "arm_result_invalid", value: secretScan ?? null };
    }
  } catch (e) {
    secretScan = { armed: false, reason: "arm_threw", error: e?.message || String(e) };
  }
  if (secretScan.armed !== true) console.warn(`[rks.attach] ${secretScanNotArmedWarning(secretScan)}`);

  // Install the stack's declared deps so a fresh child is runnable hands-free
  // (no manual `npm install`). Bounded + non-fatal — a failed install warns and
  // the scaffold still succeeds. Single install site for the scaffold flow.
  // Skipped when the content-only exclude block failed: the attach is reported as failed.
  // backlog.fix.project-init-next-steps-reports-install-outcome: keep the observed install result.
  const dependencyInstall = contentOnlyError === null ? await installDependencies(absProjectRoot) : null;

  return {
    ok: contentOnlyError === null,
    ...(dependencyInstall && typeof dependencyInstall === "object" ? { dependencyInstall } : {}),
    ...(contentOnlyError !== null ? { error: contentOnlyError } : {}),
    projectRoot: absProjectRoot,
    projectId,
    gitBootstrap,
    branchCheck,
    routekitDir: meta.routekitDir,
    projectJsonPath: meta.projectJsonPath,
    registryPath: meta.registryPath,
    kgPath,
    dendronPath,
    notesDir,
    mcpJsonPath,
    claudeSettingsPath,
    codexConfigPath,
    codexShimPath,
    hooksDir,
    ragConfigPath,
    vendor: vendorResult,
    contentOnly: contentOnlyResult,
    rksDispatcherRules,
    rksDispatcherRulesWarning: rulesWarning ?? null,
    rksCursorRules,
    rksCursorRulesWarning: cursorRulesWarning,
    cursorMcpJson,
    cursorMcpJsonWarning,
    cursorHooks,
    cursorHooksWarning,
    secretScanHook,
    secretScan,
    testRunner,
  };
}

/** @deprecated Use attachProject instead */
export const bootstrapProject = attachProject;
