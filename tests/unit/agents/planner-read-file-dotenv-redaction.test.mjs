import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as researchModule from "../../../packages/mcp-rks/src/agents/research.mjs";
import { createResearchAgent } from "../../../packages/mcp-rks/src/agents/research.mjs";
import { createPlannerAgent } from "../../../packages/mcp-rks/src/agents/planner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../../../packages/mcp-rks/src/agents");
const SECRET = "sk-live-xyz";
const LOCAL_SECRET = "local-secret-4e1b";
const UPPER_SECRET = "upper-secret-90ad";
const EXAMPLE_VALUE = "your-key-here";
const ORDINARY = "ORDINARY_SENTINEL_3c7f";

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-planner-dotenv-"));
  fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "t" }));
  fs.writeFileSync(path.join(root, ".env"), `SECRET_KEY=${SECRET}\n`);
  fs.writeFileSync(path.join(root, ".env.local"), `LOCAL_KEY=${LOCAL_SECRET}\n`);
  fs.writeFileSync(path.join(root, ".env.example"), `SECRET_KEY=${EXAMPLE_VALUE}\n`);
  fs.writeFileSync(path.join(root, "x.md"), ORDINARY);
  // Own directory: .ENV and .env collide on a case-insensitive filesystem.
  fs.mkdirSync(path.join(root, "upper"));
  fs.writeFileSync(path.join(root, "upper", ".ENV"), `UPPER_KEY=${UPPER_SECRET}\n`);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// A fresh agent per call, so no per-attempt read budget is shared between cases.
const plannerReadFile = () =>
  createPlannerAgent({ projectId: "t", storyId: "backlog.t.x", projectRoot: root }).tools.find((t) => t.name === "read_file");
const researchReadFile = () =>
  createResearchAgent({ projectId: "t", query: "q", projectRoot: root }).tools.find((t) => t.name === "read_file");

describe("planner agent read_file dotenv redaction", () => {
  it("refuses .env with no content and no variable names", async () => {
    const res = await plannerReadFile().execute({ path: ".env" });
    expect(res.withheld).toBe(true);
    expect(res).not.toHaveProperty("content");
    expect(res).not.toHaveProperty("variableNames");
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(JSON.stringify(res)).not.toContain("SECRET_KEY");
  });

  it("refuses .env.local with no content and no variable names", async () => {
    const res = await plannerReadFile().execute({ path: ".env.local" });
    expect(res.withheld).toBe(true);
    expect(res).not.toHaveProperty("content");
    expect(res).not.toHaveProperty("variableNames");
    expect(JSON.stringify(res)).not.toContain(LOCAL_SECRET);
    expect(JSON.stringify(res)).not.toContain("LOCAL_KEY");
  });

  it("refuses .env.example with no content", async () => {
    const res = await plannerReadFile().execute({ path: ".env.example" });
    expect(res.withheld).toBe(true);
    expect(res.content).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain(EXAMPLE_VALUE);
  });

  it("returns an ordinary in-root file unchanged", async () => {
    const res = await plannerReadFile().execute({ path: "x.md" });
    expect(Object.keys(res).sort()).toEqual(["content", "limit", "offset", "path", "totalLines"]);
    expect(res.path).toBe("x.md");
    expect(res.offset).toBe(0);
    expect(res.limit).toBe(200);
    expect(res.content).toBe(ORDINARY);
  });

  it("returns the same refusal as the research agent read_file", async () => {
    const planner = await plannerReadFile().execute({ path: ".env" });
    const research = await researchReadFile().execute({ path: ".env" });
    expect(planner).toEqual(research);
    expect(planner.withheld).toBe(true);
    expect(planner).not.toHaveProperty("totalLines");
  });

  it("refuses an uppercase .ENV file with no stub", async () => {
    const res = await plannerReadFile().execute({ path: "upper/.ENV" });
    expect(res.withheld).toBe(true);
    expect(res).not.toHaveProperty("redacted");
    expect(res).not.toHaveProperty("content");
    expect(JSON.stringify(res)).not.toContain(UPPER_SECRET);
  });
});

describe("research agent read_file dotenv refusal shape", () => {
  it("returns the protected-path refusal shape with no stub fields", async () => {
    const res = await researchReadFile().execute({ path: ".env" });
    expect(Object.keys(res).sort()).toEqual(["error", "path", "reason", "withheld"]);
    expect(res.withheld).toBe(true);
    expect(res.reason).toBe("protected_basename");
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(JSON.stringify(res)).not.toContain("SECRET_KEY");
  });
});

describe("single dotenv rule shared from research.mjs", () => {
  const plannerSrc = () => fs.readFileSync(path.join(SRC, "planner.mjs"), "utf8");
  const researchSrc = () => fs.readFileSync(path.join(SRC, "research.mjs"), "utf8");

  // backlog.security.exhaustive-search-dotenv-value-oracle moved the classifier into
  // packages/rag/src/tools.mjs (isDotenvSecretPath) so runExhaustiveSearch can apply it.
  it("planner.mjs and research.mjs hold no dotenv regex and tools.mjs holds the exemption once", () => {
    const toolsSrc = fs.readFileSync(path.resolve(__dirname, "../../../packages/rag/src/tools.mjs"), "utf8");
    expect(plannerSrc()).not.toContain("example|sample|template");
    expect(plannerSrc()).not.toContain("\\.env");
    expect(researchSrc().split("example|sample|template").length - 1).toBe(0);
    expect(researchSrc()).not.toContain("\\.env");
    expect(toolsSrc.split("example|sample|template").length - 1).toBe(1);
    expect(researchSrc()).not.toContain("function _isDotenvSecretPath");
    expect(researchSrc()).not.toContain("_redactDotenvHit");
    expect(researchSrc()).toMatch(/import\s*\{[^}]*\bisDotenvSecretPath\b[^}]*\}\s*from\s*['"]@routekit\/rag['"]/);
  });

  it("planner.mjs imports a research.mjs function beyond createResearchAgent and isWithinProjectRoot", () => {
    const m = plannerSrc().match(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/research\.mjs['"]/);
    expect(m).not.toBeNull();
    const names = m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    const extra = names.filter((n) => n !== "createResearchAgent" && n !== "isWithinProjectRoot");
    expect(extra.length).toBeGreaterThanOrEqual(1);
    for (const n of extra) expect(typeof researchModule[n]).toBe("function");
  });
});
