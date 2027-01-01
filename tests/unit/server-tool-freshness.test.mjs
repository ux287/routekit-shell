/**
 * backlog.fix.guardrails-off-refuses-stale-server-tools: the server tool freshness module. Unit tier: no subprocess and
 * no module-registry reset. Fixture source text is built in memory; the only repo files read are the checked-in
 * server.mjs, governance.mjs and server-tool-freshness.mjs sources. server.mjs is imported statically, which records its
 * loaded tool names, so this file never calls recordLoadedToolNames itself.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TOOL_ARG_SCHEMAS } from "../../packages/mcp-rks/src/server.mjs";
import { TOOL_NAME as GOVERNOR_INIT_TOOL } from "../../packages/mcp-rks/src/tools/governor-init.mjs";
import { TOOL_NAME as GOVERNOR_END_TOOL } from "../../packages/mcp-rks/src/tools/governor-end.mjs";
import { TOOL_NAME as ARCH_VERDICT_TOOL } from "../../packages/mcp-rks/src/workflow/arch-verdict.mjs";
import {
  SERVER_SOURCE_PATH,
  freshnessRemedy,
  loadedToolNames,
  parseServerToolBlock,
  serverToolFreshness,
  toolNamesFromServerSource,
} from "../../packages/mcp-rks/src/shared/server-tool-freshness.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_ABS = path.join(REPO_ROOT, "packages/mcp-rks/src/server.mjs");
const GOV_ABS = path.join(REPO_ROOT, "packages/mcp-rks/src/server/handlers/governance.mjs");
const MODULE_ABS = path.join(REPO_ROOT, "packages/mcp-rks/src/shared/server-tool-freshness.mjs");
const START = "export const TOOL_ARG_SCHEMAS = Object.freeze({";
const fixture = (entries, eol = "\n") => ["// header", "const x = 1;", START, ...entries, "});", "export const after = 2;"].join(eol);
const GOOD = ["  rks_zeta: zetaSchema,", "  // a comment line", "", "  [COMPUTED_TOOL]: computedSchema,", "  rks_alpha: alphaSchema,"];
const MULTI_LINE = ["  rks_alpha: alphaSchema,", "  rks_multi:", "    multiSchema,"];

describe("server-tool-freshness", () => {
  it("parseServerToolBlock reads plain entries and skips computed, comment and blank lines, with LF and CRLF", () => {
    expect(parseServerToolBlock(fixture(GOOD))).toEqual({ names: ["rks_alpha", "rks_zeta"] });
    expect(parseServerToolBlock(fixture(GOOD, "\r\n"))).toEqual({ names: ["rks_alpha", "rks_zeta"] });
    expect(toolNamesFromServerSource(fixture(GOOD))).toEqual(["rks_alpha", "rks_zeta"]);
    expect(toolNamesFromServerSource(fixture(GOOD, "\r\n"))).toEqual(["rks_alpha", "rks_zeta"]);
  });

  it("parseServerToolBlock reports block_not_found, block_not_closed, no_entries and unexpected_line, and toolNamesFromServerSource returns null for each", () => {
    const noStart = ["const x = 1;", "  rks_alpha: alphaSchema,", "});"].join("\n");
    const noEnd = ["const x = 1;", START, "  rks_alpha: alphaSchema,"].join("\n");
    const noEntries = fixture(["  // only a comment", "  [COMPUTED_TOOL]: computedSchema,", ""]);
    const multiLine = fixture(MULTI_LINE);
    const results = [noStart, noEnd, noEntries, multiLine].map((t) => ({ parsed: parseServerToolBlock(t), names: toolNamesFromServerSource(t) }));
    expect(results).toEqual([
      { parsed: { error: "block_not_found", line: null }, names: null },
      { parsed: { error: "block_not_closed", line: null }, names: null },
      { parsed: { error: "no_entries", line: 7 }, names: null },
      { parsed: { error: "unexpected_line", line: 5 }, names: null },
    ]);
  });

  it("the real server.mjs parses, lists rks_system_file_propose and rks_guardrails_off, and every name is a TOOL_ARG_SCHEMAS key", () => {
    const src = fs.readFileSync(SERVER_ABS, "utf8");
    expect(parseServerToolBlock(src).error).toBeUndefined();
    const names = toolNamesFromServerSource(src);
    expect(names).toContain("rks_system_file_propose");
    expect(names).toContain("rks_guardrails_off");
    const keys = Object.keys(TOOL_ARG_SCHEMAS);
    expect(names.filter((n) => !keys.includes(n))).toEqual([]);
    expect(path.resolve(SERVER_SOURCE_PATH)).toBe(path.resolve(SERVER_ABS));
  });

  it("every TOOL_ARG_SCHEMAS key the parse omits is a computed entry's tool name", () => {
    const src = fs.readFileSync(SERVER_ABS, "utf8");
    const names = toolNamesFromServerSource(src);
    const lines = src.split(/\r?\n/);
    const start = lines.indexOf(START);
    const end = lines.indexOf("});", start);
    const computed = lines.slice(start + 1, end).map((l) => /^ {2}\[([A-Za-z_$][A-Za-z0-9_$]*)\]: /.exec(l)).filter(Boolean).map((m) => m[1]);
    const byIdentifier = { GOVERNOR_INIT_TOOL, GOVERNOR_END_TOOL, ARCH_VERDICT_TOOL };
    const omitted = Object.keys(TOOL_ARG_SCHEMAS).filter((k) => !names.includes(k)).sort();
    expect(start).toBeGreaterThan(-1);
    expect(computed.length).toBeGreaterThan(0);
    expect(computed.filter((id) => !Object.hasOwn(byIdentifier, id))).toEqual([]);
    expect(omitted).toEqual(computed.map((id) => byIdentifier[id]).sort());
  });

  it("serverToolFreshness reports exactly the on-disk names absent from loaded", () => {
    const text = fixture(GOOD);
    const stale = serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => text });
    const fresh = serverToolFreshness({ loaded: ["rks_alpha", "rks_zeta", "rks_extra"], readSource: () => text });
    expect(stale).toEqual({ checked: true, missing: ["rks_zeta"], restartRequired: true });
    expect(fresh).toEqual({ checked: true, missing: [], restartRequired: false });
  });

  it("serverToolFreshness reports checked false with each reason and never throws", () => {
    const text = fixture(GOOD);
    const enoent = Object.assign(new Error("fixture missing file"), { code: "ENOENT" });
    const hostile = { toString() { throw new Error("fixture toString failure"); } };
    const results = [
      serverToolFreshness({ loaded: null, readSource: () => text }),
      serverToolFreshness({ loaded: [], readSource: () => text }),
      serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => { throw enoent; } }),
      serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => { throw new Error("fixture read failure"); } }),
      serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => "const nothing = 0;" }),
      serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => fixture(MULTI_LINE) }),
      serverToolFreshness({ loaded: ["rks_alpha"], readSource: () => hostile }),
    ];
    expect(results).toEqual([
      { checked: false, reason: "loaded_tools_unrecorded", detail: null, missing: [] },
      { checked: false, reason: "loaded_tools_unrecorded", detail: null, missing: [] },
      { checked: false, reason: "server_source_unreadable", detail: "ENOENT", missing: [] },
      { checked: false, reason: "server_source_unreadable", detail: "fixture read failure", missing: [] },
      { checked: false, reason: "server_source_unparseable", detail: "block_not_found", missing: [] },
      { checked: false, reason: "server_source_unparseable", detail: "unexpected_line at line 5", missing: [] },
      { checked: false, reason: "freshness_check_failed", detail: "fixture toString failure", missing: [] },
    ]);
    expect(() => serverToolFreshness(null)).not.toThrow();
    expect(typeof serverToolFreshness(null).checked).toBe("boolean");
  });

  it("importing server.mjs records its loaded names and a fresh process reports nothing missing", () => {
    expect(loadedToolNames()).toEqual(Object.keys(TOOL_ARG_SCHEMAS).sort());
    expect(serverToolFreshness()).toEqual({ checked: true, missing: [], restartRequired: false });
  });

  it("freshnessRemedy returns a distinct sentence per reason and the default otherwise", () => {
    const named = ["loaded_tools_unrecorded", "server_source_unreadable", "server_source_unparseable"].map((r) => freshnessRemedy(r));
    const fallback = freshnessRemedy("freshness_check_failed");
    const others = ["constructor", "toString", undefined, null, 42, "unknown"].map((r) => freshnessRemedy(r));
    expect(named.filter((s) => typeof s !== "string" || s.length === 0)).toEqual([]);
    expect(new Set([...named, fallback]).size).toBe(4);
    expect(others).toEqual(others.map(() => fallback));
  });

  it("no skip path: the handler calls serverToolFreshness() with no arguments, guardrailsOffSchema keeps its fields and the module reads no environment variable", () => {
    const gov = fs.readFileSync(GOV_ABS, "utf8");
    const mod = fs.readFileSync(MODULE_ABS, "utf8");
    expect(gov.split("serverToolFreshness(").length - 1).toBe(1);
    expect(gov.split("serverToolFreshness()").length - 1).toBe(1);
    expect(Object.keys(TOOL_ARG_SCHEMAS.rks_guardrails_off.shape).sort()).toEqual(["problemId", "projectId", "reason", "resume", "scope"]);
    expect(mod).not.toContain("process.env");
  });
});
