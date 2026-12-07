import fs from "node:fs";
import path from "node:path";

// Marker-delimited rks-managed section of a child project's CLAUDE.md.
// routekit project upgrade rewrites only the lines from BEGIN through END; every byte outside stays the user's.
export const CLAUDE_MD_MANAGED_BEGIN =
  "<!-- rks-managed:begin (routekit project upgrade rewrites everything from here to rks-managed:end; put your own rules outside these markers) -->";
export const CLAUDE_MD_MANAGED_END = "<!-- rks-managed:end -->";

function locate(text) {
  const lines = text.split("\n");
  const begins = [];
  const ends = [];
  lines.forEach((line, i) => {
    const t = line.trim();
    if (t === CLAUDE_MD_MANAGED_BEGIN) begins.push(i);
    if (t === CLAUDE_MD_MANAGED_END) ends.push(i);
  });
  if (begins.length === 0 && ends.length === 0) return { state: "unmarked", lines };
  if (begins.length !== 1 || ends.length !== 1 || ends[0] < begins[0]) return { state: "malformed", lines };
  return { state: "ok", lines, begin: begins[0], end: ends[0] };
}

/**
 * Pure. Replace the marked section of `current` with the marked section of `template`.
 * @returns {{ status: "refreshed" | "unchanged" | "unmarked" | "malformed" | "template_unmarked", content: string }}
 */
export function refreshManagedSection(current, template) {
  const t = locate(template);
  if (t.state !== "ok") return { status: "template_unmarked", content: current };
  const c = locate(current);
  if (c.state !== "ok") return { status: c.state, content: current };
  const managed = t.lines.slice(t.begin, t.end + 1);
  const next = [...c.lines.slice(0, c.begin), ...managed, ...c.lines.slice(c.end + 1)].join("\n");
  return { status: next === current ? "unchanged" : "refreshed", content: next };
}

/**
 * Refresh <projectRoot>/CLAUDE.md from <shellRoot>/templates/base/CLAUDE.md.
 * Writes only when the status is "refreshed"; `written` is read back from disk.
 * With dryRun true it reads only and never writes: a section that would change reports status "would_refresh".
 */
export function refreshClaudeMdManagedSection({ projectRoot, projectId, shellRoot, dryRun = false }) {
  const claudeMdPath = path.join(projectRoot, "CLAUDE.md");
  if (!fs.existsSync(claudeMdPath)) return { status: "absent", path: "CLAUDE.md", written: false };
  const templatePath = path.join(shellRoot, "templates", "base", "CLAUDE.md");
  if (!fs.existsSync(templatePath)) return { status: "template_missing", path: "CLAUDE.md", written: false };
  const template = fs.readFileSync(templatePath, "utf8").replace(/__PROJECT_ID__/g, () => projectId);
  const current = fs.readFileSync(claudeMdPath, "utf8");
  const { status, content } = refreshManagedSection(current, template);
  if (status !== "refreshed") return { status, path: "CLAUDE.md", written: false };
  if (dryRun) return { status: "would_refresh", path: "CLAUDE.md", written: false };
  fs.writeFileSync(claudeMdPath, content);
  const written = fs.readFileSync(claudeMdPath, "utf8") === content;
  return { status, path: "CLAUDE.md", written };
}

/**
 * The upgrade warning for a status that leaves CLAUDE.md unwritten for a reason the operator should know; null otherwise.
 * Used by both the dry run and the wet run so they report the same known problems.
 */
export function claudeMdManagedWarning(status) {
  switch (status) {
    case "unmarked":
      return `CLAUDE.md has no rks-managed markers and was left untouched. To receive rks rule updates, put the rks part of the file between these two lines, each on its own line and copied exactly: ${CLAUDE_MD_MANAGED_BEGIN} and ${CLAUDE_MD_MANAGED_END} (see templates/base/CLAUDE.md).`;
    case "malformed":
      return "CLAUDE.md rks-managed markers are malformed (need exactly one begin before exactly one end); file left untouched.";
    case "template_missing":
      return "CLAUDE.md rks-managed section not refreshed: the shell has no templates/base/CLAUDE.md to refresh it from.";
    case "template_unmarked":
      return "CLAUDE.md rks-managed section not refreshed: the shell's templates/base/CLAUDE.md has no rks-managed markers.";
    default:
      return null;
  }
}
