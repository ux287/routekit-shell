import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";

// backlog.feat.shell-cursor-mcp-json-portable-published
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const WS = "${workspaceFolder}";
// env keys whose value is a path; their FORM legitimately differs between the two files
const PATH_ENV_KEYS = new Set(["ROUTEKIT_PROJECT_ROOT"]);

describe("shell .cursor/mcp.json — portable", () => {
  const cursor = readJson(".cursor/mcp.json");
  const example = readJson(".mcp.json.example");

  it("no args element or env value in any server begins with / or ~", () => {
    const offenders = [];
    for (const [name, srv] of Object.entries(cursor.mcpServers)) {
      for (const a of srv.args ?? []) if (/^[/~]/.test(a)) offenders.push(`${name}.args: ${a}`);
      for (const [k, v] of Object.entries(srv.env ?? {})) if (/^[/~]/.test(v)) offenders.push(`${name}.env.${k}: ${v}`);
    }
    expect(offenders).toEqual([]);
  });

  it("rks entry uses ${workspaceFolder} for the script path and project root on the ide lane", () => {
    const rks = cursor.mcpServers.rks;
    expect(rks.command).toBe("node");
    expect(rks.args).toEqual([WS + "/packages/mcp-rks/bin/mcp-rks.mjs"]);
    expect(rks.env.ROUTEKIT_PROJECT_ROOT).toBe(WS);
    expect(rks.env.RKS_VIA_DEFAULT).toBe("ide");
  });

  it("mcpServers keys equal .mcp.json.example's", () => {
    expect(Object.keys(cursor.mcpServers).sort()).toEqual(Object.keys(example.mcpServers).sort());
  });

  it("env keys and non-path env values equal .mcp.json.example's for every server", () => {
    // Collect every mismatch inside the loops and assert once after them, so the assertion
    // is not iteration-only (test-static-analysis iteration_only_assertion).
    const mismatches = [];
    for (const name of Object.keys(example.mcpServers)) {
      const ce = cursor.mcpServers[name]?.env ?? {};
      const ee = example.mcpServers[name].env ?? {};
      const cKeys = Object.keys(ce).sort().join(",");
      const eKeys = Object.keys(ee).sort().join(",");
      if (cKeys !== eKeys) mismatches.push(`${name}.env keys: [${cKeys}] != [${eKeys}]`);
      for (const k of Object.keys(ee)) {
        if (!PATH_ENV_KEYS.has(k) && ce[k] !== ee[k]) mismatches.push(`${name}.env.${k}: ${ce[k]} != ${ee[k]}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("rks-public profile ships .cursor/mcp.json", () => {
  const doc = yaml.load(readFileSync(join(ROOT, ".routekit", "publish-profiles.yaml"), "utf8"));
  const include = doc.profiles["rks-public"].include;

  it("include contains the glob-free entry .cursor/mcp.json", () => {
    expect(include).toContain(".cursor/mcp.json");
  });

  it("include has no bare .cursor directory entry", () => {
    for (const bare of [".cursor", ".cursor/", ".cursor/*", ".cursor/**"]) expect(include).not.toContain(bare);
  });
});
