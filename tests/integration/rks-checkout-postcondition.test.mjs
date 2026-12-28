/**
 * Witness for backlog.feat.ops-flow-deterministic-checkout AC10 (mock tier, no subprocess).
 * git-utils.mjs and child_process are mocked so HEAD read after a successful `git checkout`
 * differs from the requested branch. With requireLocalBranch: true runGitCheckout must report
 * checkout_postcondition_failed; with the option omitted it keeps today's ok: true and runs no
 * ref check.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const g = vi.hoisted(() => ({ heads: [], calls: [] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn(() => ({ stdout: "", stderr: "", status: 0 })) };
});

vi.mock("../../packages/mcp-rks/src/server/git/git-utils.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  const runGit = vi.fn((_root, args) => {
    g.calls.push(args);
    if (args[0] === "check-ref-format") return args[args.length - 1];
    if (args[0] === "show-ref") return "";
    if (args[0] === "branch") return args.includes("-r") ? "" : `  ${args[args.length - 1]}`;
    if (args[0] === "checkout") return "";
    throw new Error(`unexpected git ${args.join(" ")}`);
  });
  const getCurrentBranch = vi.fn(() => g.heads.shift());
  return { ...actual, runGit, getCurrentBranch };
});

const { runGitCheckout } = await import("../../packages/mcp-rks/src/server/git/git-core.mjs");

beforeEach(() => {
  g.heads = [];
  g.calls = [];
});

describe("runGitCheckout post-checkout HEAD check", () => {
  it("requireLocalBranch reports checkout_postcondition_failed when HEAD after checkout is not the branch", async () => {
    g.heads = ["staging", "HEAD"];
    const res = await runGitCheckout({ projectRoot: "/fixture/unused", branch: "feature-x", requireLocalBranch: true });
    expect(res).toMatchObject({ ok: false, reason: "checkout_postcondition_failed", previousBranch: "staging", currentBranch: "HEAD" });
    expect(g.calls.filter((a) => a[0] === "checkout")).toHaveLength(1);
  });

  it("requireLocalBranch reports ok true when HEAD after checkout equals the branch", async () => {
    g.heads = ["staging", "feature-x"];
    const res = await runGitCheckout({ projectRoot: "/fixture/unused", branch: "feature-x", requireLocalBranch: true });
    expect(res).toMatchObject({ ok: true, previousBranch: "staging", currentBranch: "feature-x" });
  });

  it("without requireLocalBranch the result stays ok true and no ref check runs", async () => {
    g.heads = ["staging", "HEAD"];
    const res = await runGitCheckout({ projectRoot: "/fixture/unused", branch: "feature-x" });
    expect(res).toMatchObject({ ok: true, previousBranch: "staging", currentBranch: "HEAD" });
    expect(g.calls.filter((a) => a[0] === "check-ref-format" || a[0] === "show-ref")).toEqual([]);
  });
});
