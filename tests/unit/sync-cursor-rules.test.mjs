/**
 * backlog.feat.cursor-shell-repo-rules — scripts/sync-cursor-rules.mjs renders root CLAUDE.md
 * into .cursor/rules/rks-shell-dispatcher.mdc (alwaysApply) and --check fails on drift.
 * The "committed shell Cursor rule" block is the CI drift guard (AC4/AC5).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { renderShellCursorRule, syncShellCursorRule } from "../../scripts/sync-cursor-rules.mjs";
import { normalizeExportIdentity } from "../../packages/mcp-rks/src/server/publish.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "sync-cursor-rules.mjs");
const RULE_REL = ".cursor/rules/rks-shell-dispatcher.mdc";
const SAMPLE = "# CLAUDE.md\n\nYou are the **Dispatcher**.\n\n## Rules\n- one: two\n";

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function runCli(scriptPath, args) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", timeout: 15_000 });
}

let tmp;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-cursor-rules-")));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeClaude(text = SAMPLE) {
  fs.writeFileSync(path.join(tmp, "CLAUDE.md"), text);
}

describe("renderShellCursorRule", () => {
  it("emits an alwaysApply frontmatter block with a description and ends with the source verbatim", () => {
    const out = renderShellCursorRule(SAMPLE);
    expect(out.startsWith("---\n")).toBe(true);
    const close = out.indexOf("\n---\n", 3);
    expect(close).toBeGreaterThan(0);
    const fmLines = out.slice(4, close).split("\n");
    expect(fmLines).toContain("alwaysApply: true");
    const desc = fmLines.find((l) => l.startsWith("description:"));
    expect(desc).toBeDefined();
    expect(desc.slice("description:".length).trim().length).toBeGreaterThan(0);
    expect(out.endsWith(SAMPLE)).toBe(true);
  });
});

describe("syncShellCursorRule write mode", () => {
  it("creates the rule from CLAUDE.md in a repo with no .cursor and returns written", () => {
    writeClaude();
    expect(fs.existsSync(path.join(tmp, ".cursor"))).toBe(false);
    const r = syncShellCursorRule({ repoRoot: tmp });
    expect(r.status).toBe("written");
    expect(fs.readFileSync(path.join(tmp, RULE_REL), "utf8")).toBe(renderShellCursorRule(SAMPLE));
  });

  it("returns unchanged on a second call and does not rewrite the file", () => {
    writeClaude();
    syncShellCursorRule({ repoRoot: tmp });
    const dest = path.join(tmp, RULE_REL);
    const past = new Date("2020-01-01T00:00:00Z");
    fs.utimesSync(dest, past, past);
    const r = syncShellCursorRule({ repoRoot: tmp });
    expect(r.status).toBe("unchanged");
    expect(fs.statSync(dest).mtime.getTime()).toBe(past.getTime());
  });
});

describe("syncShellCursorRule check mode", () => {
  it("returns drift and writes nothing when the rule file is missing", () => {
    writeClaude();
    const r = syncShellCursorRule({ repoRoot: tmp, check: true });
    expect(r.status).toBe("drift");
    expect(fs.existsSync(path.join(tmp, ".cursor"))).toBe(false);
  });

  it("returns drift and leaves the rule untouched when CLAUDE.md changed without regeneration", () => {
    writeClaude();
    syncShellCursorRule({ repoRoot: tmp });
    const dest = path.join(tmp, RULE_REL);
    const before = fs.readFileSync(dest, "utf8");
    writeClaude(SAMPLE + "\n## Added later\n");
    const r = syncShellCursorRule({ repoRoot: tmp, check: true });
    expect(r.status).toBe("drift");
    expect(fs.readFileSync(dest, "utf8")).toBe(before);
  });

  it("returns unchanged when the rule matches the render", () => {
    writeClaude();
    syncShellCursorRule({ repoRoot: tmp });
    expect(syncShellCursorRule({ repoRoot: tmp, check: true }).status).toBe("unchanged");
  });

  it("returns source_missing when CLAUDE.md is absent", () => {
    expect(syncShellCursorRule({ repoRoot: tmp, check: true }).status).toBe("source_missing");
    expect(fs.existsSync(path.join(tmp, ".cursor"))).toBe(false);
  });
});

describe("sync-cursor-rules.mjs CLI --check", () => {
  function copyScript() {
    fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    const dest = path.join(tmp, "scripts", "sync-cursor-rules.mjs");
    fs.copyFileSync(SCRIPT, dest);
    return dest;
  }

  it("exits 1 on drift", () => {
    const script = copyScript();
    writeClaude();
    const res = runCli(script, ["--check"]);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(fs.existsSync(path.join(tmp, RULE_REL))).toBe(false);
  });

  it("exits 1 when CLAUDE.md is absent", () => {
    const script = copyScript();
    const res = runCli(script, ["--check"]);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
  });

  it("exits 0 when the rule is up to date", () => {
    const script = copyScript();
    writeClaude();
    expect(runCli(script, []).status).toBe(0);
    const res = runCli(script, ["--check"]);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
  });
});

describe("syncShellCursorRule write scope", () => {
  it("writes only rks-shell-dispatcher.mdc and leaves rks-dispatcher.mdc and mcp.json untouched", () => {
    writeClaude();
    const mcp = path.join(tmp, ".cursor", "mcp.json");
    const child = path.join(tmp, ".cursor", "rules", "rks-dispatcher.mdc");
    fs.mkdirSync(path.dirname(child), { recursive: true });
    fs.writeFileSync(mcp, '{"mcpServers":{}}\n');
    fs.writeFileSync(child, "sentinel\n");
    const before = listFiles(tmp);
    expect(syncShellCursorRule({ repoRoot: tmp }).status).toBe("written");
    expect(listFiles(tmp)).toEqual([...before, RULE_REL].sort());
    expect(fs.readFileSync(mcp, "utf8")).toBe('{"mcpServers":{}}\n');
    expect(fs.readFileSync(child, "utf8")).toBe("sentinel\n");
  });
});

describe("public mirror identity (Q1 = B)", () => {
  const FROM = "routekit-shell-core";
  const TO = "routekit-shell";
  const IDENT = `# CLAUDE.md\n\n**projectId**: \`"${FROM}"\`\n\nProse mentioning ${FROM} a second time.\n`;

  it("the rendered header names no routekit-shell-core, so the mirror rewrite commutes with the render", () => {
    expect(renderShellCursorRule("")).not.toContain(FROM);
    expect(renderShellCursorRule(IDENT).split(FROM).join(TO)).toBe(renderShellCursorRule(IDENT.split(FROM).join(TO)));
  });

  it("normalizeExportIdentity rewrites the rule with CLAUDE.md and keeps it equal to a fresh render", () => {
    writeClaude(IDENT);
    syncShellCursorRule({ repoRoot: tmp });
    const { changed } = normalizeExportIdentity(tmp, FROM, TO);
    expect(changed).toContain("CLAUDE.md");
    expect(changed).toContain(RULE_REL);
    const claude = fs.readFileSync(path.join(tmp, "CLAUDE.md"), "utf8");
    expect(claude).not.toContain(FROM);
    expect(fs.readFileSync(path.join(tmp, RULE_REL), "utf8")).toBe(renderShellCursorRule(claude));
  });

  it("normalizeExportIdentity does not error or report the rule when the export has no rule file", () => {
    writeClaude(IDENT);
    let res;
    expect(() => {
      res = normalizeExportIdentity(tmp, FROM, TO);
    }).not.toThrow();
    expect(res.changed).not.toContain(RULE_REL);
    expect(fs.existsSync(path.join(tmp, ".cursor"))).toBe(false);
  });

  it("the rks-public include list contains the shell Cursor rule", () => {
    const config = yaml.load(fs.readFileSync(path.join(REPO_ROOT, ".routekit", "publish-profiles.yaml"), "utf8"));
    expect(config.profiles["rks-public"].include).toContain(RULE_REL);
  });
});

describe("committed shell Cursor rule (drift guard)", () => {
  it("the rule file exists in the repository", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, RULE_REL))).toBe(true);
  });

  it("matches a fresh render of root CLAUDE.md", () => {
    const claude = fs.readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8");
    const committed = fs.readFileSync(path.join(REPO_ROOT, RULE_REL), "utf8");
    expect(
      committed,
      "CLAUDE.md changed without regenerating the Cursor rule: run node scripts/sync-cursor-rules.mjs and ship .cursor/rules/rks-shell-dispatcher.mdc (list it in the story's targetFiles)",
    ).toBe(renderShellCursorRule(claude));
  });

  it("node scripts/sync-cursor-rules.mjs --check exits 0 against the repository tree", () => {
    const res = runCli(SCRIPT, ["--check"]);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
  });
});
