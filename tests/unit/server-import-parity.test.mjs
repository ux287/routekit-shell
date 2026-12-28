/**
 * backlog.fix.server-import-parity-refused-before-build - unit tier.
 * A story whose authored blocks leave a server handler static import binding unmirrored in server.mjs
 * is refused by findServerImportParityIssues, which readPlanReadyGate (rks_arch_verdict,
 * rks_test_block_check) and runPlanReadyTool (rks_plan_ready) compose.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterAll } from "vitest";
import {
  parseStaticImportBindings,
  countStaticImportStatements,
  unmetHandlerBindings,
  applyAuthoredEdits,
  checkServerImportParity,
  SERVER_ENTRY_REL,
  HANDLERS_DIR_REL,
} from "../../packages/mcp-rks/src/server/server-import-parity.mjs";
import { findServerImportParityIssues } from "../../packages/mcp-rks/src/server/plan-ready.mjs";
import { readPlanReadyGate } from "../../packages/mcp-rks/src/server/handlers/governance.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AT = "@@";
const NL = "\n";
const HANDLER_REL = HANDLERS_DIR_REL + "/h.mjs";
const MOD_REL = "packages/mcp-rks/src/server/mod.mjs";
const HANDLER_IMPORT = "import { a } from \"../mod.mjs\";";
const SERVER_IMPORT = "import { a } from \"./server/mod.mjs\";";

const roots = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function fixture({ server = SERVER_IMPORT + NL + "import fs from \"fs\";" + NL, handler = HANDLER_IMPORT + NL, withServer = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-sip-unit-")));
  roots.push(root);
  fs.mkdirSync(path.join(root, HANDLERS_DIR_REL), { recursive: true });
  fs.writeFileSync(path.join(root, MOD_REL), "export const a = 1;" + NL + "export const b = 2;" + NL);
  fs.writeFileSync(path.join(root, HANDLER_REL), handler);
  if (withServer) fs.writeFileSync(path.join(root, SERVER_ENTRY_REL), server);
  return root;
}

function block(file, search, replace) {
  return ["#" + "## " + file, "", AT + "SEARCH", search, AT + "REPLACE", replace, AT + "END", ""].join(NL);
}

function story(blocks) {
  const files = [...new Set(blocks.map((b) => b.file))];
  return {
    frontmatter: { id: "backlog.fix.sip-unit-fixture", targetFiles: files.map((p) => ({ path: p, op: "edit" })) },
    body: ["#" + "# Problem", "", "fixture", "", ...blocks.map((b) => block(b.file, b.search, b.replace))].join(NL),
  };
}

const addB = { file: HANDLER_REL, search: HANDLER_IMPORT, replace: "import { a, b } from \"../mod.mjs\";" };
const serverAddB = { file: SERVER_ENTRY_REL, search: SERVER_IMPORT, replace: "import { a, b } from \"./server/mod.mjs\";" };

describe("parseStaticImportBindings", () => {
  it("SIP-1 reads default, named, aliased, multi-line and namespace imports", () => {
    const src = [
      "import fs from \"fs\";",
      "import { a, b as c } from \"./x.mjs\";",
      "import {",
      "  d,",
      "  e as f,",
      "} from \"../y.mjs\";",
      "import * as ns from \"z\";",
      "const later = 1;",
    ].join(NL);
    expect(parseStaticImportBindings(src)).toEqual([
      { spec: "fs", names: [{ imported: "default", local: "fs" }] },
      { spec: "./x.mjs", names: [{ imported: "a", local: "a" }, { imported: "b", local: "c" }] },
      { spec: "../y.mjs", names: [{ imported: "d", local: "d" }, { imported: "e", local: "f" }] },
      { spec: "z", names: [{ imported: "*", local: "ns" }] },
    ]);
    expect(countStaticImportStatements(src)).toBe(4);
  });

  it("SIP-2 the live governance.mjs is fully parsed and fully mirrored by the live server.mjs (GV-TR14 agreement)", () => {
    const govRel = HANDLERS_DIR_REL + "/governance.mjs";
    const gov = fs.readFileSync(path.join(REPO_ROOT, govRel), "utf8");
    const server = fs.readFileSync(path.join(REPO_ROOT, SERVER_ENTRY_REL), "utf8");
    expect(parseStaticImportBindings(gov).length).toBeGreaterThan(0);
    expect(parseStaticImportBindings(gov).length).toBe(countStaticImportStatements(gov));
    expect(unmetHandlerBindings(gov, govRel, server)).toEqual([]);
  });
});

describe("applyAuthoredEdits", () => {
  it("SIP-3 applies a unique SEARCH and refuses a missing or ambiguous one", () => {
    expect(applyAuthoredEdits("x" + NL + "y" + NL, [{ search: "y", replace: "z" }])).toEqual({ ok: true, text: "x" + NL + "z" + NL });
    expect(applyAuthoredEdits("x" + NL, [{ search: "q", replace: "z" }])).toMatchObject({ ok: false, reason: "search_not_found" });
    expect(applyAuthoredEdits("y" + NL + "y" + NL, [{ search: "y", replace: "z" }])).toMatchObject({ ok: false, reason: "search_ambiguous" });
  });
});

describe("findServerImportParityIssues", () => {
  it("SIP-4 a handler binding added without a server.mjs mirror is one blocking issue", () => {
    const root = fixture();
    const issues = findServerImportParityIssues({ ...story([addB]), projectRoot: root });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      check: "server_import_parity",
      file: HANDLER_REL,
      missing: [{ spec: "../mod.mjs", imported: "b", local: "b", serverSpec: "./server/mod.mjs" }],
    });
    expect(issues[0].message).toContain(HANDLER_REL);
    expect(issues[0].suggestion).toContain(SERVER_ENTRY_REL);
    expect(issues[0].suggestion).toContain("./server/mod.mjs");
  });

  it("SIP-5 the same binding mirrored by the story's own server.mjs block passes", () => {
    const root = fixture();
    expect(findServerImportParityIssues({ ...story([addB, serverAddB]), projectRoot: root })).toEqual([]);
  });

  it("SIP-6 a mirror under a different local name does not count", () => {
    const root = fixture();
    const alias = { file: HANDLER_REL, search: HANDLER_IMPORT, replace: "import { a, b as bee } from \"../mod.mjs\";" };
    const issues = findServerImportParityIssues({ ...story([alias, serverAddB]), projectRoot: root });
    expect(issues.map((i) => i.missing)).toEqual([[{ spec: "../mod.mjs", imported: "b", local: "bee", serverSpec: "./server/mod.mjs" }]]);
  });

  it("SIP-7 a new handler specifier with no server.mjs import names the server-relative specifier", () => {
    const root = fixture();
    const other = { file: HANDLER_REL, search: HANDLER_IMPORT, replace: HANDLER_IMPORT + NL + "import { q } from \"../other.mjs\";" };
    const issues = findServerImportParityIssues({ ...story([other]), projectRoot: root });
    expect(issues.map((i) => i.missing)).toEqual([[{ spec: "../other.mjs", imported: "q", local: "q", serverSpec: "./server/other.mjs" }]]);
  });

  it("SIP-8 a server.mjs block that drops a mirror an unchanged handler needs is reported on that handler", () => {
    const root = fixture();
    const drop = { file: SERVER_ENTRY_REL, search: SERVER_IMPORT, replace: "import { b } from \"./server/mod.mjs\";" };
    const issues = findServerImportParityIssues({ ...story([drop]), projectRoot: root });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ check: "server_import_parity", file: HANDLER_REL, missing: [{ spec: "../mod.mjs", imported: "a", local: "a" }] });
  });

  it("SIP-9 drift already on disk is not the story's change", () => {
    const drifted = "import { a, b } from \"../mod.mjs\";";
    const root = fixture({ handler: drifted + NL });
    const touch = { file: HANDLER_REL, search: drifted, replace: drifted + NL + "// unrelated comment" };
    expect(findServerImportParityIssues({ ...story([touch]), projectRoot: root })).toEqual([]);
  });

  it("SIP-10 fails closed when a handler block cannot be applied", () => {
    const root = fixture();
    const stale = { file: HANDLER_REL, search: "import { nothing } from \"../mod.mjs\";", replace: "import { b } from \"../mod.mjs\";" };
    const issues = findServerImportParityIssues({ ...story([stale]), projectRoot: root });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ check: "server_import_parity", file: HANDLER_REL, reason: "search_not_found" });
  });

  it("SIP-11 fails closed on an import form the contract does not read", () => {
    const root = fixture();
    const mixed = { file: HANDLER_REL, search: HANDLER_IMPORT, replace: HANDLER_IMPORT + NL + "import d2, { b } from \"../mod.mjs\";" };
    const issues = findServerImportParityIssues({ ...story([mixed]), projectRoot: root });
    expect(issues.map((i) => i.reason)).toContain("import_form_unparsed");
  });

  it("SIP-12 is inert without server.mjs, and for a story that touches neither server.mjs nor a handler", () => {
    const bare = fixture({ withServer: false });
    expect(findServerImportParityIssues({ ...story([addB]), projectRoot: bare })).toEqual([]);
    const root = fixture();
    const unrelated = { file: MOD_REL, search: "export const b = 2;", replace: "export const b = 3;" };
    expect(findServerImportParityIssues({ ...story([unrelated]), projectRoot: root })).toEqual([]);
  });
});

describe("checkServerImportParity", () => {
  it("SIP-15 a withheld handler or server.mjs path is a content_withheld issue", () => {
    const root = fixture();
    const handlerWithheld = checkServerImportParity({ projectRoot: root, edits: [addB], isWithheld: (rel) => rel === HANDLER_REL });
    expect(handlerWithheld.map((i) => [i.check, i.file, i.reason])).toEqual([["server_import_parity", HANDLER_REL, "content_withheld"]]);
    const serverWithheld = checkServerImportParity({ projectRoot: root, edits: [addB], isWithheld: (rel) => rel === SERVER_ENTRY_REL });
    expect(serverWithheld.map((i) => [i.check, i.file, i.reason])).toEqual([["server_import_parity", SERVER_ENTRY_REL, "content_withheld"]]);
  });

  it("SIP-16 is inert when the handlers directory is absent", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rks-sip-unit-")));
    roots.push(root);
    fs.mkdirSync(path.join(root, path.dirname(SERVER_ENTRY_REL)), { recursive: true });
    fs.writeFileSync(path.join(root, SERVER_ENTRY_REL), SERVER_IMPORT + NL);
    expect(fs.existsSync(path.join(root, HANDLERS_DIR_REL))).toBe(false);
    expect(checkServerImportParity({ projectRoot: root, edits: [addB] })).toEqual([]);
  });
});

describe("gate wiring", () => {
  it("SIP-13 readPlanReadyGate reports the issue for an unmirrored binding and not for a mirrored one", () => {
    const root = fixture();
    const bad = story([addB]);
    const gate = readPlanReadyGate({ projectRoot: root, parsed: { data: bad.frontmatter, content: bad.body } });
    expect(gate.gateIssues.filter((g) => g.check === "server_import_parity").map((g) => g.file)).toEqual([HANDLER_REL]);
    const good = story([addB, serverAddB]);
    const passed = readPlanReadyGate({ projectRoot: root, parsed: { data: good.frontmatter, content: good.body } });
    expect(passed.gateIssues.filter((g) => g.check === "server_import_parity")).toEqual([]);
  });

  it("SIP-14 readPlanReadyGate composes the predicate before its one projection, and runPlanReadyTool after create_block_fence_cut_short", () => {
    const gov = fs.readFileSync(path.join(REPO_ROOT, HANDLERS_DIR_REL, "governance.mjs"), "utf8");
    const start = gov.search(/\nconst readPlanReadyGate\s*=/);
    const end = gov.indexOf("export { readPlanReadyGate", start);
    expect(start).toBeGreaterThan(-1);
    const gateBody = gov.slice(start, end);
    const anchored = gateBody.indexOf("findAnchoredLocationUneditedIssues(input)");
    const parity = gateBody.indexOf("findServerImportParityIssues(input)");
    const projection = gateBody.indexOf("const gateIssues = issues.map(");
    expect(anchored).toBeGreaterThan(-1);
    expect(parity).toBeGreaterThan(anchored);
    expect(projection).toBeGreaterThan(parity);

    const pr = fs.readFileSync(path.join(REPO_ROOT, "packages/mcp-rks/src/server/plan-ready.mjs"), "utf8");
    const tool = pr.indexOf("export async function runPlanReadyTool(");
    const anchorOnly = pr.indexOf("issues.push(...findAnchorOnlyEditTargetIssues({ frontmatter, body, projectRoot }));", tool);
    const fenceCutShort = pr.indexOf("issues.push(...findCreateBlockFenceCutShortIssues({ frontmatter, body, projectRoot }));", tool);
    const push = pr.indexOf("issues.push(...findServerImportParityIssues({ frontmatter, body, projectRoot }));", tool);
    expect(tool).toBeGreaterThan(-1);
    expect(anchorOnly).toBeGreaterThan(tool);
    expect(fenceCutShort).toBeGreaterThan(anchorOnly);
    expect(push).toBeGreaterThan(fenceCutShort);
  });
});
