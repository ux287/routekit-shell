// CREATE FILE: tests/unit/dispatch-parse-refusal-no-file-text.test.mjs
// backlog.fix.dispatch-parse-refusal-no-file-text — .rks/project.json read and parse refusals from
// routekit fetch-allowlist, and the dispatch rksVersion stamp read, never carry the file's text or an
// error message. In-process only: temp project roots under os.tmpdir(), injected deps, no subprocess.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleFetchAllowlistCommand } from "../../packages/cli/src/cli/fetch-allowlist.js";
import { checkRksVersion } from "../../packages/cli/src/cli/dispatch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SENTINEL = "sntlq7vx";

const tmpRoots = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (tmpRoots.length) fs.rmSync(tmpRoots.pop(), { recursive: true, force: true });
});

/** A temp project root; .rks/project.json holds text when text is given, else is absent. */
function mkRoot(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-parse-refusal-"));
  tmpRoots.push(root);
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  if (text !== undefined) fs.writeFileSync(path.join(root, ".rks", "project.json"), text);
  return root;
}
const cfgFile = (root) => path.join(root, ".rks", "project.json");

const parseMessageOf = (text) => {
  try {
    JSON.parse(text);
    return "";
  } catch (e) {
    return String(e.message);
  }
};

function mkDeps() {
  const events = [];
  const confirms = [];
  const deps = {
    isTTY: true,
    confirm: async (q) => {
      confirms.push(q);
      return true;
    },
    emit: async (type, payload) => {
      events.push({ type, payload });
    },
    stdout: { write: () => {} },
  };
  return { deps, events, confirms };
}

const runCmd = (root, sub, host, deps) =>
  handleFetchAllowlistCommand(
    { sub, kv: { path: root }, args: host === undefined ? ["fetch-allowlist", sub] : ["fetch-allowlist", sub, host] },
    deps,
  );

describe("dispatch-parse-refusal-no-file-text — fetch-allowlist and the rksVersion stamp read", () => {
  it("AC3: a .rks/project.json that is not valid JSON returns exactly '<file> is not valid JSON' for list, add and remove at a terminal, with no sentinel", async () => {
    expect(parseMessageOf(SENTINEL)).toContain(SENTINEL);
    const root = mkRoot(SENTINEL);
    const file = cfgFile(root);
    const expected = `${file} is not valid JSON`;
    const { deps, events, confirms } = mkDeps();
    const list = await runCmd(root, "list", undefined, deps);
    const add = await runCmd(root, "add", "api.example.net", deps);
    const remove = await runCmd(root, "remove", "example.com", deps);
    expect(list).toMatchObject({ ok: false, op: "list", error: expected });
    expect(add).toMatchObject({ ok: false, op: "add", error: expected });
    expect(remove).toMatchObject({ ok: false, op: "remove", error: expected });
    expect(JSON.stringify([list, add, remove])).not.toContain(SENTINEL);
    expect(confirms).toEqual([]);
    expect(events).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(SENTINEL);
  });

  it("AC4: a .rks/project.json that cannot be read returns 'cannot read <file>: <CODE>' with the errno code, else 'read error', never the error message", async () => {
    const dirRoot = mkRoot();
    fs.mkdirSync(cfgFile(dirRoot));
    const { deps } = mkDeps();
    const asDir = await runCmd(dirRoot, "list", undefined, deps);
    expect(asDir).toMatchObject({ ok: false, op: "list", error: `cannot read ${cfgFile(dirRoot)}: EISDIR` });
    const noCodeRoot = mkRoot("{}");
    const badCodeRoot = mkRoot("{}");
    const noCodeFile = cfgFile(noCodeRoot);
    const badCodeFile = cfgFile(badCodeRoot);
    const realRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((p, ...rest) => {
      if (String(p) === noCodeFile) throw new Error(`read failed ${SENTINEL}`);
      if (String(p) === badCodeFile) throw Object.assign(new Error(`read failed ${SENTINEL}`), { code: `E ${SENTINEL}` });
      return realRead.call(fs, p, ...rest);
    });
    const noCode = await runCmd(noCodeRoot, "list", undefined, deps);
    const badCode = await runCmd(badCodeRoot, "list", undefined, deps);
    expect(noCode).toMatchObject({ ok: false, op: "list", error: `cannot read ${noCodeFile}: read error` });
    expect(badCode).toMatchObject({ ok: false, op: "list", error: `cannot read ${badCodeFile}: read error` });
    expect(JSON.stringify([asDir, noCode, badCode])).not.toContain(SENTINEL);
  });

  it("AC4 source: neither readJsonFile in dispatch.js nor readProjectJson in fetch-allowlist.js references an error's .message", () => {
    const dispatchSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/dispatch.js"), "utf8");
    const allowSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/cli/src/cli/fetch-allowlist.js"), "utf8");
    const dStart = dispatchSrc.indexOf("function readJsonFile(p) {");
    const aStart = allowSrc.indexOf("function readProjectJson(file) {");
    expect(dStart).toBeGreaterThanOrEqual(0);
    expect(aStart).toBeGreaterThanOrEqual(0);
    const dBody = dispatchSrc.slice(dStart, dispatchSrc.indexOf("\n}\n", dStart));
    const aBody = allowSrc.slice(aStart, allowSrc.indexOf("\n}\n", aStart));
    expect(dBody).toContain("JSON.parse(");
    expect(aBody).toContain("JSON.parse(");
    expect(dBody).not.toMatch(/\.message\b/);
    expect(aBody).not.toMatch(/\.message\b/);
  });

  it("AC6: checkRksVersion reads a valid stamp and treats an invalid or missing project.json as no readable rks version, as before", () => {
    const valid = mkRoot(JSON.stringify({ id: "child", rksVersion: "0.85.0" }));
    const invalid = mkRoot(SENTINEL);
    const missing = mkRoot();
    const v = checkRksVersion({ projectRoot: valid, projectId: "child" });
    const i = checkRksVersion({ projectRoot: invalid, projectId: "child" });
    const m = checkRksVersion({ projectRoot: missing, projectId: "child" });
    expect(v).toEqual({ ok: true, rksVersion: "0.85.0", rksVersionSource: "stamp" });
    expect(i).toMatchObject({ ok: false, reason: "rks_version_unsupported", rksVersion: null, rksVersionSource: "stamp" });
    expect(m).toMatchObject({ ok: false, reason: "rks_version_unsupported", rksVersion: null, rksVersionSource: "stamp" });
    expect(i.message).toBe(m.message);
    expect(i.message).toContain("no readable rks version");
    expect(i.message).not.toContain(SENTINEL);
  });
});
