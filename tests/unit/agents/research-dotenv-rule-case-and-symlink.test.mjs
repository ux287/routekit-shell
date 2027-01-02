import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createResearchAgent } from "../../../packages/mcp-rks/src/agents/research.mjs";

const SECRET = "sk-dotenv-case-secret-7f3a91";
const EXEMPT_BODY = "API_KEY=your-key-here\n";
const PLAIN_BODY = "hello plain file\n";
const SECRET_NAMES = [".ENV", ".Env", ".ENV.LOCAL", ".env.Production"];
const EXEMPT_NAMES = [".env.example", ".ENV.EXAMPLE", ".Env.Sample", ".env.TEMPLATE"];

let parent;
let root;

// One directory per name, so names that differ only in case never share a directory.
function fixture(dir, name, body) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, dir, name), body);
  return `${dir}/${name}`;
}
function symlinkFixture(linkRel, targetRel) {
  fs.mkdirSync(path.dirname(path.join(root, linkRel)), { recursive: true });
  fs.symlinkSync(path.join(root, targetRel), path.join(root, linkRel));
  return linkRel;
}
const readFileTool = () =>
  createResearchAgent({ projectId: "t", query: "q", projectRoot: root }).tools.find((t) => t.name === "read_file");
async function shortCircuit(rel) {
  const cfg = createResearchAgent({ projectId: "t", query: `read ${rel} verbatim`, projectRoot: root });
  expect(typeof cfg.shortCircuit).toBe("function");
  return cfg.shortCircuit();
}

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), "rks-dotenv-case-"));
  root = path.join(parent, "proj");
  fs.mkdirSync(root);
});
afterEach(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

describe("research dotenv rule case and symlink", () => {
  it("read_file refuses case-variant dotenv names with no content and no variable names", async () => {
    const outcomes = [];
    for (const [i, name] of SECRET_NAMES.entries()) {
      const rel = fixture(`s${i}`, name, `API_KEY=${SECRET}\n`);
      const res = await readFileTool().execute({ path: rel });
      const text = JSON.stringify(res);
      outcomes.push({
        name,
        withheld: res.withheld === true,
        hasContent: "content" in res,
        stub: "variableNames" in res || "redacted" in res,
        leaked: text.includes(SECRET) || text.includes("API_KEY"),
      });
    }
    expect(outcomes).toEqual(SECRET_NAMES.map((name) => ({ name, withheld: true, hasContent: false, stub: false, leaked: false })));
  });

  it("verbatim short-circuit returns null for case-variant dotenv names", async () => {
    for (const [i, name] of SECRET_NAMES.entries()) {
      const rel = fixture(`s${i}`, name, `API_KEY=${SECRET}\n`);
      const res = await shortCircuit(rel);
      expect(res, name).toBeNull();
      expect(JSON.stringify(res ?? null), name).not.toContain(SECRET);
    }
  });

  it("read_file refuses case-variant .env.example/.sample/.template names with no content", async () => {
    const outcomes = [];
    for (const [i, name] of EXEMPT_NAMES.entries()) {
      const rel = fixture(`e${i}`, name, EXEMPT_BODY);
      const res = await readFileTool().execute({ path: rel });
      outcomes.push({ name, withheld: res.withheld === true, hasContent: "content" in res, leaked: JSON.stringify(res).includes("your-key-here") });
    }
    expect(outcomes).toEqual(EXEMPT_NAMES.map((name) => ({ name, withheld: true, hasContent: false, leaked: false })));
  });

  it("verbatim short-circuit returns null for case-variant .env.example/.sample/.template names", async () => {
    const outcomes = [];
    for (const [i, name] of EXEMPT_NAMES.entries()) {
      const rel = fixture(`e${i}`, name, EXEMPT_BODY);
      outcomes.push({ name, result: await shortCircuit(rel) });
    }
    expect(outcomes).toEqual(EXEMPT_NAMES.map((name) => ({ name, result: null })));
  });

  it("read_file refuses a non-dotenv-named symlink to an in-root .env", async () => {
    fs.writeFileSync(path.join(root, ".env"), `API_KEY=${SECRET}\n`);
    const rel = symlinkFixture("notes/cfg.txt", ".env");
    const res = await readFileTool().execute({ path: rel });
    expect(res.withheld).toBe(true);
    expect(res).not.toHaveProperty("content");
    expect(res).not.toHaveProperty("redacted");
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("verbatim short-circuit returns null for a non-dotenv-named symlink to an in-root .env", async () => {
    fs.writeFileSync(path.join(root, ".env"), `API_KEY=${SECRET}\n`);
    const rel = symlinkFixture("notes/cfg.txt", ".env");
    const res = await shortCircuit(rel);
    expect(res).toBeNull();
    expect(JSON.stringify(res ?? null)).not.toContain(SECRET);
  });

  it("a non-dotenv-named symlink to an ordinary file reads normally through both callers", async () => {
    fixture("plain", "data.txt", PLAIN_BODY);
    const rel = symlinkFixture("notes/link.txt", "plain/data.txt");
    const rf = await readFileTool().execute({ path: rel });
    expect(rf.redacted).toBeFalsy();
    expect(JSON.stringify(rf)).toContain("hello plain file");
    const sc = await shortCircuit(rel);
    expect(sc).toMatchObject({ ok: true, answer: PLAIN_BODY });
  });

  it("both callers agree on dotenv classification for every fixture", async () => {
    const rels = [];
    for (const [i, name] of SECRET_NAMES.entries()) rels.push(fixture(`s${i}`, name, `API_KEY=${SECRET}\n`));
    for (const [i, name] of EXEMPT_NAMES.entries()) rels.push(fixture(`e${i}`, name, EXEMPT_BODY));
    fs.writeFileSync(path.join(root, ".env"), `API_KEY=${SECRET}\n`);
    rels.push(".env");
    rels.push(symlinkFixture("notes/cfg.txt", ".env"));
    fixture("plain", "data.txt", PLAIN_BODY);
    rels.push(symlinkFixture("notes/link.txt", "plain/data.txt"));
    const outcomes = [];
    for (const rel of rels) {
      const rf = await readFileTool().execute({ path: rel });
      const sc = await shortCircuit(rel);
      outcomes.push({ rel, agree: (sc === null) === (rf.withheld === true), stub: "redacted" in rf || "variableNames" in rf });
    }
    expect(outcomes).toEqual(rels.map((rel) => ({ rel, agree: true, stub: false })));
  });

  it("lowercase .env, .env.local and .env.example are refused by read_file and return null from the short-circuit", async () => {
    const cases = [[".env", `API_KEY=${SECRET}\n`, SECRET], [".env.local", `API_KEY=${SECRET}\n`, SECRET], [".env.example", EXEMPT_BODY, "your-key-here"]];
    const outcomes = [];
    for (const [i, [name, body, secret]] of cases.entries()) {
      const rel = fixture(`l${i}`, name, body);
      const rf = await readFileTool().execute({ path: rel });
      const sc = await shortCircuit(rel);
      outcomes.push({
        name,
        withheld: rf.withheld === true,
        stub: "redacted" in rf || "variableNames" in rf,
        shortCircuit: sc,
        leaked: JSON.stringify([rf, sc ?? null]).includes(secret),
      });
    }
    expect(outcomes).toEqual(cases.map(([name]) => ({ name, withheld: true, stub: false, shortCircuit: null, leaked: false })));
  });
});
