/**
 * Witness for backlog.fix.exec-commit-missing-story-trailer.
 *
 * runGitCommit gains an optional storyId. When given, the commit carries a line-exact
 * `Story: <storyId>` trailer in the same trailer block as Co-Authored-By; when absent the
 * message is byte-identical to the pre-change format. The end-to-end cases prove that an
 * exec-shaped commit merged into the integration branch BY HAND is accepted as evidence by
 * repairPhaseToIntegrated: with the trailer it is admitted as `form: "trailer"`; without it, only
 * a subject that is exactly `feat(exec): <id>` is admitted (`form: "legacy_exec_subject"`), and
 * any other trailerless subject is refused.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Mock only the embedding step, never commitAndEmbed: the real git commit must run.
vi.mock("@routekit/rag/tools", () => ({
  runRagEmbed: vi.fn().mockResolvedValue({ ok: true, addedEmbeddings: 0, removedCount: 0 }),
}));

import { runGitCommit } from "../../packages/mcp-rks/src/server/git/git-workflow.mjs";
import { repairPhaseToIntegrated } from "../../packages/mcp-rks/src/workflow/auto-phase.mjs";

const { isDiffPartialForStory } = await import("../../packages/mcp-rks/src/server/review.mjs");

const TIMEOUT = 20_000;
const g = (cwd, args, extra = {}) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: TIMEOUT, ...extra });
const CO_AUTHOR_ID = "Test Author <test@example.com>";
const CO_AUTHOR = `Co-Authored-By: ${CO_AUTHOR_ID}`;

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rks-exec-trailer-"));
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  g(root, ["init", "-b", "staging"]);
  g(root, ["config", "user.email", "t@t"]);
  g(root, ["config", "user.name", "t"]);
  g(root, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(root, "init.txt"), "init\n");
  g(root, ["add", "-A"]);
  g(root, ["commit", "-m", "init"]);
  g(root, ["checkout", "-b", "rks/exec-branch"]);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const headBody = () => g(root, ["log", "-1", "--format=%B"]);
const headLines = () => headBody().split("\n").map((l) => l.trim());
// backlog.feat.commit-provenance-trailer: every rks commit ends with one Rks-Provenance trailer
// line. bodyWithoutProv asserts it is there as the final line and returns the rest, so the
// whole-body pins below still compare everything else byte-for-byte.
const PROV_TAIL = /\nRks-Provenance: v1 [^\n]*$/;
const bodyWithoutProv = () => {
  const body = headBody().trimEnd();
  expect(body).toMatch(PROV_TAIL);
  return body.replace(PROV_TAIL, "").trimEnd();
};

function writeStory(id, phase) {
  fs.writeFileSync(
    path.join(root, "notes", `${id}.md`),
    `---\nid: "${id}"\ntitle: "T"\ncreated: 1\nupdated: 2\nphase: "${phase}"\n---\n\n## Problem\n\nbody\n`,
  );
}
const phaseOf = (id) =>
  /phase:\s*"([^"]+)"/.exec(fs.readFileSync(path.join(root, "notes", `${id}.md`), "utf8"))?.[1];

/** An exec-shaped commit, produced by the real runGitCommit exactly as exec.mjs calls it. */
async function execCommit({ message, storyId, omitStoryId = false, omitCoAuthor = false }) {
  const file = `src-${Math.random().toString(36).slice(2)}.mjs`;
  fs.writeFileSync(path.join(root, file), "// work\n");
  const args = { projectRoot: root, message, scope: "exec", type: "feat", files: [file] };
  if (!omitStoryId) args.storyId = storyId;
  if (!omitCoAuthor) args.coAuthor = CO_AUTHOR_ID;
  const res = await runGitCommit(args);
  expect(res.ok).toBe(true);
  return g(root, ["rev-parse", "HEAD"]).trim();
}

/** The manual merge the peer performed: exec branch merged into the integration branch by hand. */
function manualMergeToStaging() {
  g(root, ["checkout", "staging"]);
  g(root, ["merge", "--no-ff", "rks/exec-branch", "-m", "manual merge"]);
}

const repair = (id) => repairPhaseToIntegrated(root, id, "p", { integrationBranch: "staging" });

describe("runGitCommit Story trailer", { timeout: 30_000 }, () => {
  it("appends a line-exact Story trailer when storyId is given", async () => {
    const id = "backlog.fix.some-story";
    await execCommit({ message: id, storyId: id });
    const lines = headLines();
    expect(lines[0]).toBe(`feat(exec): ${id}`);
    expect(lines).toContain(`Story: ${id}`);
    expect(lines).toContain(CO_AUTHOR);
  });

  it("places Story in the same trailer block as Co-Authored-By", async () => {
    const id = "backlog.fix.some-story";
    await execCommit({ message: id, storyId: id });
    const trailers = g(root, ["interpret-trailers", "--parse"], { input: headBody() });
    expect(trailers).toContain(`Story: ${id}`);
    expect(trailers).toContain(CO_AUTHOR);
  });

  it("produces exactly today's message when storyId is omitted", async () => {
    await execCommit({ message: "some-slug", omitStoryId: true });
    expect(bodyWithoutProv()).toBe(`feat(exec): some-slug\n\n${CO_AUTHOR}`);
  });

  it.each([[undefined], [null], [""]])("carries no Story line when storyId is %s (slug-only exec)", async (storyId) => {
    await execCommit({ message: "some-slug", storyId });
    expect(headLines().some((l) => l.startsWith("Story:"))).toBe(false);
    expect(bodyWithoutProv()).toBe(`feat(exec): some-slug\n\n${CO_AUTHOR}`);
  });
});

describe("runGitCommit Co-Authored-By is caller-sourced", { timeout: 30_000 }, () => {
  it("writes no Co-Authored-By line when coAuthor is omitted", async () => {
    await execCommit({ message: "some-slug", omitStoryId: true, omitCoAuthor: true });
    expect(bodyWithoutProv()).toBe("feat(exec): some-slug");
  });

  it("keeps Story a parseable trailer when coAuthor is omitted", async () => {
    const id = "backlog.fix.some-story";
    await execCommit({ message: id, storyId: id, omitCoAuthor: true });
    expect(bodyWithoutProv()).toBe(`feat(exec): ${id}\n\nStory: ${id}`);
    const trailers = g(root, ["interpret-trailers", "--parse"], { input: headBody() });
    expect(trailers).toContain(`Story: ${id}`);
    expect(trailers).not.toContain("Co-Authored-By");
  });
});

// ARCH round 1 R9: the rks_git_commit HANDLER (server.mjs), driven through the real server
// (createServer over InMemoryTransport, the precedent in tests/integration/stash-create-containment.test.mjs).
// loadProjectContext needs .rks/project.json and the KG file at the override root; files: [file]
// keeps the untracked .rks/ out of the commit.
describe("rks_git_commit handler reports a rejected coAuthor", { timeout: 30_000 }, () => {
  const WARNING = "coAuthor was not 'Name <email>'; no Co-Authored-By trailer was written";

  async function callGitCommitTool(extra) {
    fs.mkdirSync(path.join(root, ".rks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".rks", "project.json"), JSON.stringify({ id: "test-project", kgFile: ".rks/kg.yaml" }));
    fs.writeFileSync(path.join(root, ".rks", "kg.yaml"), "{}\n");
    const file = `src-${Math.random().toString(36).slice(2)}.mjs`;
    fs.writeFileSync(path.join(root, file), "// work\n");
    const prevRoot = process.env.ROUTEKIT_PROJECT_ROOT;
    const prevId = process.env.ROUTEKIT_PROJECT_ID;
    process.env.ROUTEKIT_PROJECT_ROOT = root;
    process.env.ROUTEKIT_PROJECT_ID = "test-project";
    const { createServer } = await import("../../packages/mcp-rks/src/server.mjs");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createServer();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    // backlog.fix.test-suite-takes-real-governor-tokens: a real ship-flow session issued in this
    // process, and the call runs with the token gate armed (NODE_ENV=production, RKS_TEST_MODE and
    // RKS_SKIP_PREFLIGHT cleared); the env is restored and the session ended in the finally below.
    const { createSession, endSession } = await import("../../packages/mcp-rks/src/shared/governor-token.mjs");
    // Pass 6: the call also runs under a temp HOME (HOME, USERPROFILE and XDG_CONFIG_HOME), removed in the finally.
    const { token } = createSession({ projectId: "test-project", flowType: "ship" });
    const armedKeys = ["NODE_ENV", "RKS_TEST_MODE", "RKS_SKIP_PREFLIGHT", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "RKS_REGISTRY_PATH"];
    const prevGate = Object.fromEntries(armedKeys.map((k) => [k, process.env[k]]));
    const gateHome = fs.mkdtempSync(path.join(os.tmpdir(), "armed-gate-home-"));
    process.env.NODE_ENV = "production";
    delete process.env.RKS_TEST_MODE;
    delete process.env.RKS_SKIP_PREFLIGHT;
    process.env.HOME = gateHome;
    process.env.USERPROFILE = gateHome;
    process.env.XDG_CONFIG_HOME = path.join(gateHome, ".config");
    // A temp project registry (the VITEST-only RKS_REGISTRY_PATH seam), never the live projects/index.jsonl.
    process.env.RKS_REGISTRY_PATH = path.join(gateHome, "registry.jsonl");
    try {
      const r = await client.callTool({
        name: "rks_git_commit",
        arguments: { projectId: "test-project", message: "some-slug", scope: "exec", type: "feat", files: [file], _governorToken: token, ...extra },
      });
      return JSON.parse(r.content[0].text);
    } finally {
      for (const k of armedKeys) {
        if (prevGate[k] === undefined) delete process.env[k];
        else process.env[k] = prevGate[k];
      }
      fs.rmSync(gateHome, { recursive: true, force: true });
      endSession(token);
      await client.close().catch(() => {});
      if (prevRoot === undefined) delete process.env.ROUTEKIT_PROJECT_ROOT; else process.env.ROUTEKIT_PROJECT_ROOT = prevRoot;
      if (prevId === undefined) delete process.env.ROUTEKIT_PROJECT_ID; else process.env.ROUTEKIT_PROJECT_ID = prevId;
    }
  }

  it("still commits, writes no Co-Authored-By line and returns coAuthorRejected for a malformed coAuthor", async () => {
    const errSpy = vi.spyOn(console, "error");
    try {
      const res = await callGitCommitTool({ coAuthor: "not an identity" });
      expect(res.ok).toBe(true);
      expect(res.coAuthorRejected).toBe(true);
      expect(res.coAuthorWarning).toBe(WARNING);
      expect(headBody()).not.toContain("Co-Authored-By");
      expect(errSpy).toHaveBeenCalledWith(WARNING);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("returns no coAuthorRejected field for a well-formed coAuthor and writes the caller trailer", async () => {
    const res = await callGitCommitTool({ coAuthor: CO_AUTHOR_ID });
    expect(res.ok).toBe(true);
    expect(res).not.toHaveProperty("coAuthorRejected");
    expect(bodyWithoutProv().endsWith(CO_AUTHOR)).toBe(true);
  });

  it("returns no coAuthorRejected field when coAuthor is omitted", async () => {
    const res = await callGitCommitTool({});
    expect(res.ok).toBe(true);
    expect(res).not.toHaveProperty("coAuthorRejected");
    expect(headBody()).not.toContain("Co-Authored-By");
  });
});

describe("rks_phase_repair evidence after a manual merge of an exec commit", { timeout: 30_000 }, () => {
  it("accepts the merged exec commit as evidence for a story at executed", async () => {
    const id = "backlog.fix.exec-shipped-by-hand";
    const sha = await execCommit({ message: id, storyId: id });
    manualMergeToStaging();
    writeStory(id, "executed");

    const res = await repair(id);

    expect(res.reason).not.toBe("no_merged_commit_for_story");
    expect(res.ok).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.evidence.commit).toBe(sha);
    expect(res.evidence.form).toBe("trailer");
    expect(phaseOf(id)).toBe("integrated");
  });

  it("CONTROL: the same merged exec commit without the trailer is admitted by its exact legacy subject", async () => {
    const id = "backlog.fix.exec-shipped-by-hand";
    const sha = await execCommit({ message: id, omitStoryId: true });
    // Fixture shape: no Story line at all, and the subject is exactly the legacy exec subject.
    expect(headLines().some((l) => l.startsWith("Story:"))).toBe(false);
    expect(headLines()[0]).toBe(`feat(exec): ${id}`);
    manualMergeToStaging();
    writeStory(id, "executed");

    const res = await repair(id);

    expect(res.ok).toBe(true);
    expect(res.repaired).toBe(true);
    expect(res.evidence.form).toBe("legacy_exec_subject");
    expect(res.evidence.commit).toBe(sha);
    expect(phaseOf(id)).toBe("integrated");
  });

  it("CONTROL: a merged trailerless exec commit whose subject is not the story's legacy subject is refused", async () => {
    const id = "backlog.fix.exec-shipped-by-hand";
    await execCommit({ message: "some-other-slug", omitStoryId: true });
    expect(headLines()[0]).toBe("feat(exec): some-other-slug");
    manualMergeToStaging();
    writeStory(id, "executed");

    const res = await repair(id);

    expect(res.reason).toBe("no_merged_commit_for_story");
    expect(phaseOf(id)).toBe("executed");
  });

  it("REFUSES a story id that is a strict prefix of the merged exec commit's story id", async () => {
    const prefix = "backlog.fix.foo";
    const longer = "backlog.fix.foo.child";
    await execCommit({ message: longer, storyId: longer });
    manualMergeToStaging();
    writeStory(prefix, "executed");

    const res = await repair(prefix);

    expect(res.reason).toBe("no_merged_commit_for_story");
    expect(phaseOf(prefix)).toBe("executed");
  });
});

describe("isDiffPartialForStory matches the Story trailer line-exactly", { timeout: 30_000 }, () => {
  it("POSITIVE CONTROL: the exact trailer on the target branch reports a partial diff", async () => {
    const id = "backlog.fix.foo.child";
    await execCommit({ message: id, storyId: id });
    manualMergeToStaging();
    expect(isDiffPartialForStory(root, "staging", id)).toBe(true);
  });

  it("REFUSES a story id that is a strict prefix of a merged trailer's id", async () => {
    const longer = "backlog.fix.foo.child";
    await execCommit({ message: longer, storyId: longer });
    manualMergeToStaging();
    expect(isDiffPartialForStory(root, "staging", "backlog.fix.foo")).toBe(false);
  });

  it("does not treat a dot in the story id as a wildcard", async () => {
    const other = "backlog.fix.aXb";
    await execCommit({ message: other, storyId: other });
    manualMergeToStaging();
    expect(isDiffPartialForStory(root, "staging", "backlog.fix.a.b")).toBe(false);
  });

  it("keeps its failure semantics", () => {
    expect(isDiffPartialForStory(root, "staging", null)).toBe(false);
    expect(isDiffPartialForStory(root, null, "backlog.fix.x")).toBe(false);
    expect(isDiffPartialForStory(root, "no-such-ref-xyz", "backlog.fix.x")).toBe(true);
  });
});

describe("exec call site", () => {
  it("passes plan.problemId as storyId to runGitCommit", () => {
    const src = fs.readFileSync(
      path.resolve("packages/mcp-rks/src/server/exec.mjs"),
      "utf8",
    );
    expect(src).toMatch(/runGitCommit\(\{[^}]*storyId:\s*plan\.problemId[^}]*\}\)/);
  });
});
