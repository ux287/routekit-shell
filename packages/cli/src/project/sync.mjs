import fs from "node:fs";
import path from "node:path";
import { readRksVersion, advanceStamp } from "./read-rks-version.mjs";
import { loadSkillsExclude } from "./skills-manifest.mjs";
import { readShellIdentity, substituteSourceIdentity } from "./source-identity.mjs";
import { BACKUP_DIR } from "./backup-path.mjs";
import { readContentOnly } from "./content-only.mjs";
// healGitignore is upgrade's .gitignore self-heal (IGNORE_RULES, which include .rks/.backup/).
// upgrade.mjs imports this module too; the cycle is safe because neither module calls the other's
// exports at evaluation time.
import { healGitignore } from "./upgrade.mjs";

/**
 * backlog.fix.shell-self-sync-skill-wipe-health-gate
 *
 * Are these two paths THE SAME DIRECTORY? Compared by filesystem identity (device + inode), not by
 * string. A string compare is defeated by every one of: a trailing slash, a `..` segment, a symlink,
 * and a case-variant on a case-insensitive volume (macOS default) — and `realpathSync` still cannot
 * see two DIFFERENT real paths that share an inode (a hardlink, or a bind mount). dev+ino sees all
 * of them, because it asks the filesystem what the thing IS rather than what it is spelled.
 *
 * The guard fires on IDENTITY, never on CONTAINMENT. A legitimate child at <shellRoot>/children/kid
 * is a different directory and must sync normally — a `startsWith` guard would refuse it, and every
 * fixture that uses sibling temp dirs would stay green while it did.
 *
 * ENOENT/ENOTDIR on EITHER side means that path does not exist — `attach` legitimately passes a
 * projectRoot it is about to create, and the CLI asks "is this record the shell?" about roots that
 * may be stale. A directory that does not exist cannot BE another directory, so `false` is the
 * correct and safe answer: there is nothing to destroy. (And if it is `shellRoot` that is missing,
 * syncProject's required-source check throws loudly a few lines later — the failure is reported, not
 * swallowed.)
 *
 * Every OTHER stat error RETHROWS. An EACCES/EPERM/ELOOP quietly caught here would read as "not the
 * same directory" and license the destructive copy on a path that IS the shell — a bypass of the one
 * guard standing between a typo and a wiped shell.
 */
export function sameDirectory(a, b) {
  const statOrNull = (p) => {
    try {
      return fs.statSync(p);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    }
  };
  const sa = statOrNull(a);
  if (!sa) return false;
  const sb = statOrNull(b);
  if (!sb) return false;
  return sa.dev === sb.dev && sa.ino === sb.ino;
}

export class SelfSyncRefusedError extends Error {
  constructor(message, { projectRoot, shellRoot, at } = {}) {
    super(message);
    this.name = "SelfSyncRefusedError";
    this.code = "self_sync_refused";
    this.projectRoot = projectRoot;
    this.shellRoot = shellRoot;
    this.at = at;
  }
}

export class MissingRequiredSourceError extends Error {
  constructor(message, { source } = {}) {
    super(message);
    this.name = "MissingRequiredSourceError";
    this.code = "missing_required_source";
    this.source = source;
  }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/**
 * Write `content` (the prior bytes of `filePath`) to `<projectRoot>/.rks/.backup/<rel>.bak.<stamp>`.
 * The root is the child's projectRoot, given explicitly rather than discovered by walking up, so the
 * backup always lands in the child's gitignored backup directory (upgrade.mjs IGNORE_RULES). Never
 * overwrites an existing backup: on EEXIST the stamp is incremented, as backup-path.mjs does.
 * @returns {string} absolute backup path
 */
function backupToChildBackupDir(projectRoot, filePath, content, stamp) {
  const rel = path.relative(projectRoot, filePath);
  let n = Math.trunc(Number(stamp));
  for (;;) {
    const dest = path.join(projectRoot, BACKUP_DIR, `${rel}.bak.${n}`);
    ensureDir(path.dirname(dest));
    try {
      fs.writeFileSync(dest, content, { flag: "wx" });
      return dest;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        n += 1;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Write the child's own `.routekit/skills-manifest.json` from the skills it ACTUALLY received.
 *
 * backlog.fix.skills-manifest-never-distributed-to-children. Nothing wrote this file into a child,
 * so `loadSkillsManifest(projectRoot)` in preflight always hit ENOENT, and its `manifest_missing`
 * branch sets `skillsPassed = true` WITHOUT STATTING A SINGLE SKILL DIRECTORY. `core_skills` was a
 * permanent no-op green in every child — a health oracle certifying a corpse, which is the exact
 * failure the skills check was added to end, reproduced one layer out.
 *
 * DERIVED, never restated. `skillNames` is the set that survived the `continue` in the caller's copy
 * loop — the names the child genuinely got. Copying the SHELL's manifest instead would let the child
 * advertise a skill it never received: on a published-mirror clone `whitepaper` is stripped, so the
 * child would claim it, preflight would stat it, and a clean tree would read as a deficit. That is
 * `backlog.fix.preflight-core-skills-not-distributed`'s false RED, reintroduced one layer out.
 *
 * Deriving it at CHECK time from the child's own disk would be worse still: expected would equal
 * actual by construction, so a wipe would delete the skills and the evidence together, and the check
 * could never fail. This file is a RECORD OF AN OBSERVATION, taken at distribution time and outliving
 * whatever happens to the directories afterwards. That is what lets it witness a wipe.
 *
 * `shellOnly` is `[]` because a shell-only skill is never copied — the caller's loop skips it before
 * reaching here. `notPublished` is deliberately OMITTED: both readers default it to `[]`, so every
 * absent skill classifies as genuinely missing. Fails closed.
 *
 * An EMPTY copy set writes NOTHING. `loadSkillsManifest` rejects an empty `skills` array as
 * `manifest_malformed`, which today degrades to the same green as a missing file but becomes an
 * unconditional RED once backlog.fix.preflight-core-skills-greens-unreadable-manifest ships. Emitting
 * `{"skills": []}` would therefore be harmless now and fatal later — a landmine set by this story for
 * that one. Absent is the honest state for a child that received no skills.
 *
 * @param {string} projectRoot Child project root.
 * @param {string[]} skillNames Skill directory names actually copied into the child.
 * @returns {string|null} The path written, or null when nothing was written.
 */
export function writeChildSkillsManifest(projectRoot, skillNames) {
  const skills = [...new Set(skillNames)].sort();
  if (skills.length === 0) return null;
  const dir = path.join(projectRoot, ".routekit");
  ensureDir(dir);
  const manifestPath = path.join(dir, "skills-manifest.json");
  const body = {
    $comment:
      "Inventory of the skills THIS CHILD received, recorded at distribution time by rks. Derived " +
      "from the skills actually copied — not restated from the shell's manifest — so it cannot " +
      "advertise a skill the child does not have. Rewritten on every bootstrap and sync. Do not " +
      "hand-edit: a hand-authored list is a second list free to drift, which is what this file exists " +
      "to prevent.",
    version: 1,
    skills,
    shellOnly: [],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(body, null, 2)}\n`);
  return manifestPath;
}

function copyDirOverwriteTracked(srcDir, destDir, projectRoot, updated) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  ensureDir(destDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirOverwriteTracked(src, dest, projectRoot, updated);
    } else if (entry.isFile()) {
      ensureDir(path.dirname(dest));
      fs.copyFileSync(src, dest);
      updated.push(path.relative(projectRoot, dest));
    }
  }
}

export function syncProject({ projectRoot, projectId, shellRoot, refreshStamp = true }) {
  // backlog.fix.shell-self-sync-skill-wipe-health-gate — THE ENTRY GUARD.
  //
  // Syncing a directory FROM ITSELF destroys it. The skills loop below rm's each destination skill
  // before copying the source over it; when projectRoot === shellRoot they are the SAME directory, so
  // the rm deletes the source and the copy then finds nothing to copy and silently no-ops. Exit 0.
  // "Synced 0 file(s)". Every skill, gone, and nothing said so.
  //
  // This is not hypothetical: `setup.mjs` registers the shell in its OWN registry, and three callers
  // then loop that registry with no idea one of the records IS the shell — `project upgrade --all`,
  // `routekit doctor`, and bootstrap. It cost a clean-machine UAT round: 17 skills deleted, rks
  // reporting itself healthy the whole time.
  //
  // Refuse LOUDLY. A silent skip here would just be a quieter version of the same bug.
  if (sameDirectory(projectRoot, shellRoot)) {
    throw new SelfSyncRefusedError(
      `refusing to sync ${projectRoot} from itself — projectRoot and shellRoot are the same directory. ` +
        `A shell is not one of its own children; syncing it from itself deletes its skills. ` +
        `If you meant to sync a child, pass that child's path; if you meant to update the shell, use git.`,
      { projectRoot, shellRoot, at: "syncProject" },
    );
  }

  const updated = [];
  // Prompt files overwritten after a backup (see step 2). Declared before any step so that a throw
  // from ANY later step still reports them: by then the overwrite has happened, and a rerun would
  // find the files identical and never report it again.
  const differences = [];
  try {
    syncSteps({ projectRoot, projectId, shellRoot, refreshStamp, updated, differences });
  } catch (err) {
    if (differences.length > 0) throw withDifferences(err, differences);
    throw err;
  }
  // An own property on the array, so every caller that treats the result as a plain array
  // (spreads, `.length`, iteration) is unaffected.
  updated.differences = differences;
  return updated;
}

/**
 * Attach `differences` to an error thrown after prompt files were already overwritten: as an own
 * property (for doctor's fixer record) and in the message (which every CLI catch prints).
 */
function withDifferences(err, differences) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.differences = differences;
  e.message +=
    ` [before this failure, sync had already overwritten differing prompt file(s): ` +
    differences.map((d) => `${d.path} (prior content backed up to ${d.backupPath})`).join("; ") +
    "]";
  return e;
}

function syncSteps({ projectRoot, projectId, shellRoot, refreshStamp, updated, differences }) {
  // 1. Hooks — overwrite from generic template
  const srcHooks = path.join(shellRoot, "templates", "generic", ".routekit", "hooks");
  const destHooks = path.join(projectRoot, ".routekit", "hooks");
  copyDirOverwriteTracked(srcHooks, destHooks, projectRoot, updated);

  // 2. Governor and agent prompts — overwrite
  //
  // backlog.fix.child-agent-prompts-never-refreshed-and-drift-invisible. The filter accepts
  // `agent-*.md` as well as `governor-*.md`, matching the attach/init writer in bootstrap.mjs.
  // Before it accepted only `governor-*`, so a child's agent prompts stayed at their attach-time
  // version through every sync, upgrade, adopt and doctor fixer run.
  //
  // `agent-*.md` is rks-owned (overwrite), but child customisation of it is UNMEASURED, not
  // absent. So a child agent prompt whose content differs from the shell copy is backed up first,
  // under the child's gitignored `.rks/.backup/` (outside `.rks/prompts`, so neither this loop nor a
  // drift check enumerates the backup as a prompt), and named with its backup path on
  // `updated.differences`. Never a silent overwrite. An identical file produces no entry and no
  // backup.
  const srcPrompts = path.join(shellRoot, ".rks", "prompts");
  if (fs.existsSync(srcPrompts)) {
    const destPrompts = path.join(projectRoot, ".rks", "prompts");
    ensureDir(destPrompts);
    const stamp = Date.now();
    let gitignoreChecked = false;
    for (const file of fs.readdirSync(srcPrompts)) {
      const isPrompt = (file.startsWith("governor-") || file.startsWith("agent-")) && file.endsWith(".md");
      if (!isPrompt) continue;
      const src = path.join(srcPrompts, file);
      const dest = path.join(destPrompts, file);
      // The differences entry for this file, recorded only once the overwrite has landed.
      let difference = null;
      if (file.startsWith("agent-") && fs.existsSync(dest)) {
        const prior = fs.readFileSync(dest);
        if (!prior.equals(fs.readFileSync(src))) {
          // The backup directory must be ignored in the child BEFORE the first backup lands, or a
          // plain `project sync` / doctor fixer leaves untracked dirt. Same self-heal upgrade runs;
          // skipped for content-only children, whose .rks/ is excluded wholesale and whose
          // .gitignore is client content.
          if (!gitignoreChecked) {
            gitignoreChecked = true;
            if (!readContentOnly(projectRoot) && healGitignore(projectRoot).length > 0) {
              updated.push(".gitignore");
            }
          }
          const backupAbs = backupToChildBackupDir(projectRoot, dest, prior, stamp);
          difference = {
            path: toPosix(path.relative(projectRoot, dest)),
            backupPath: toPosix(path.relative(projectRoot, backupAbs)),
          };
        }
      }
      // backlog.fix.sync-prompt-differences-recorded-after-copy. The entry is pushed only AFTER the
      // copy succeeds: pushed before it, a failed copy was reported (by withDifferences) as an
      // overwrite that never happened. A failed copy of a backed-up file names the backup and says
      // the overwrite failed; an earlier file that WAS overwritten is still appended by the outer
      // withDifferences, truthfully.
      try {
        fs.copyFileSync(src, dest);
      } catch (err) {
        if (!difference) throw err;
        const e = err instanceof Error ? err : new Error(String(err));
        e.message +=
          ` [${difference.path}: prior content backed up to ${difference.backupPath}; ` +
          `the overwrite failed, so the file may be unchanged]`;
        throw e;
      }
      if (difference) differences.push(difference);
      updated.push(path.relative(projectRoot, dest));
    }
  }

  // 3. Skills — overwrite with projectId substitution
  //
  // Skills are a REQUIRED source, unlike hooks/prompts/agents above (each of which is legitimately
  // optional and tolerated when absent). A shell with no skills to hand out is a broken shell, and
  // the old `if (existsSync)` turned that into a silent no-op: "Synced 0 file(s)", exit 0 — the same
  // silence that made the self-sync wipe invisible. Say it out loud instead.
  const srcSkills = path.join(shellRoot, ".claude", "skills");
  if (!fs.existsSync(srcSkills)) {
    throw new MissingRequiredSourceError(
      `shell has no skills to sync: ${srcSkills} does not exist. Skills are required — a shell that ` +
        `cannot hand out skills cannot bootstrap or repair a child. Restore them from git ` +
        `(\`git checkout HEAD -- .claude/skills\`) and retry.`,
      { source: srcSkills },
    );
  }
  {
    const skillsExclude = loadSkillsExclude(shellRoot);
    const destSkills = path.join(projectRoot, ".claude", "skills");
    ensureDir(destSkills);
    // MIRROR-CLONE FALLBACK. On a published-mirror clone the sentinel is already spent, so the
    // sentinel-only replacement below matches nothing and a child that bootstrapped correctly has
    // its skills reverted to source-project names by the next sync. Same recovery bootstrap uses,
    // from the SAME shared implementation.
    const shellIdentity = readShellIdentity(shellRoot);
    let anySentinelSubstituted = false;
    let anyIdentitySubstituted = false;
    let skillFilesVisited = 0;
    // The observed copy set. Appended AFTER the copy, so a skill that threw on the way in is not
    // recorded as delivered — the manifest states what happened, not what was attempted.
    const copiedSkills = [];
    for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
      if (!entry.isDirectory() || skillsExclude.has(entry.name)) continue;
      const srcSkill = path.join(srcSkills, entry.name);
      const destSkill = path.join(destSkills, entry.name);
      // THE POINT-OF-DESTRUCTION GUARD. The entry guard above compares projectRoot to shellRoot, and
      // that is not enough: projectRoot can be a genuinely DIFFERENT directory whose
      // .claude/skills — or one skill inside it — is a SYMLINK back to the shell's. Then src and
      // dest are the same directory, this rm deletes THROUGH the link, and the shell is wiped with
      // the entry guard none the wiser. Check identity where the destruction actually happens; that
      // also closes the TOCTOU window between the entry check and this line.
      if (fs.existsSync(destSkill) && sameDirectory(srcSkill, destSkill)) {
        throw new SelfSyncRefusedError(
          `refusing to delete ${destSkill} — it is the same directory as its own copy source ` +
            `${srcSkill}. Removing it would destroy the source and silently sync nothing.`,
          { projectRoot, shellRoot, at: "skills" },
        );
      }
      if (fs.existsSync(destSkill)) fs.rmSync(destSkill, { recursive: true, force: true });
      copyDirOverwriteTracked(srcSkill, destSkill, projectRoot, updated);
      // Substitutes THE SENTINEL ONLY. The surviving placeholder token is deliberately not
      // named anywhere in this file and must never be substituted here. The projectId-equality
      // exemption is DELETED: it would exempt the public mirror (whose registered id IS
      // "routekit-shell") and ship it an unsubstituted sentinel. Self-protection is the
      // same-directory refusals above.
      if (projectId) {
        // Shallow by design — one level, skill dir to *.md — matching this loop's existing shape.
        for (const f of fs.readdirSync(destSkill).filter(n => n.endsWith(".md"))) {
          const fp = path.join(destSkill, f);
          const content = fs.readFileSync(fp, "utf8");
          skillFilesVisited += 1;
          let replaced = content.replace(/__RKS_SOURCE_PROJECT__/g, projectId);
          if (replaced !== content) anySentinelSubstituted = true;
          if (shellIdentity.id && shellIdentity.id !== projectId) {
            const afterIdentity = substituteSourceIdentity(replaced, shellIdentity.id, projectId);
            if (afterIdentity !== replaced) anyIdentitySubstituted = true;
            replaced = afterIdentity;
          }
          if (replaced !== content) fs.writeFileSync(fp, replaced);
        }
      }
      copiedSkills.push(entry.name);
    }
    // Rewritten on EVERY sync, not only when the set changes. A sync that adds or removes a skill
    // must leave the manifest agreeing with the directories it just wrote; a write-once manifest
    // would go stale in exactly the case the check exists to catch.
    writeChildSkillsManifest(projectRoot, copiedSkills);
    // A sync that substituted NOTHING while there was something to substitute is the silent no-op
    // this story removes. Reporting success on a tree it did not change is a status not sourced
    // from an observation of that tree.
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
        `[rks] sync: nothing was substituted in the skills delivered to "${projectId}". ` +
          `Looked for ${sought} read from ${shellIdentity.idFile}, and for the source-project ` +
          `sentinel; neither appeared in ${srcSkills}. The child's skills may still name the ` +
          `source project.`,
      );
    }
  }

  // 4. Agent definitions — overwrite (flat .md files; no projectId substitution — they
  //    declare Claude Code subagents by tool allowlist, not project identity). Mirrors the
  //    bootstrap seed so `project upgrade` repairs children scaffolded before agents shipped.
  const srcAgents = path.join(shellRoot, ".claude", "agents");
  if (fs.existsSync(srcAgents)) {
    const destAgents = path.join(projectRoot, ".claude", "agents");
    ensureDir(destAgents);
    for (const file of fs.readdirSync(srcAgents)) {
      if (!file.endsWith(".md")) continue;
      fs.copyFileSync(path.join(srcAgents, file), path.join(destAgents, file));
      updated.push(path.relative(projectRoot, path.join(destAgents, file)));
    }
  }

  // Refresh the child's rksVersion stamp to the running shell version so a plain
  // `routekit project sync` no longer leaves a stale stamp (the drift that let a child
  // run many versions behind, blind). Opt-out via refreshStamp:false — the upgrade path
  // passes false so IT stamps LAST for crash-safety. Idempotent (only writes when the
  // stamp actually differs); sibling-preserving + safe on missing/malformed via advanceStamp.
  if (refreshStamp) {
    const shellVersion = readRksVersion(shellRoot);
    if (shellVersion) {
      const rksJsonPath = path.join(projectRoot, ".rks", "project.json");
      let current = null;
      try {
        current = JSON.parse(fs.readFileSync(rksJsonPath, "utf8")).rksVersion ?? null;
      } catch {
        /* missing/malformed — advanceStamp will create/repair */
      }
      if (current !== shellVersion) {
        advanceStamp(rksJsonPath, shellVersion);
        updated.push(path.relative(projectRoot, rksJsonPath));
      }
    }
  }
}
