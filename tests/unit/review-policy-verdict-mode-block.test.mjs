// backlog.fix.review-policy-verdict-mode-block: a review policy with verdictMode block keeps a reviewer's block
// verdict instead of softening it to warn. Every policy here is YAML this test writes into a temp root under
// os.tmpdir(). The repo's own .rks/review-policy.yaml and the template policy are never read: what those files
// contain is a [process] check on the built diff.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadReviewPolicy, computeFinalVerdict } from "../../packages/mcp-rks/src/server/review.mjs";

const BLOCK_CATEGORIES = ["enforcement_modification", "security_issue"];
const SOFT_BLOCK = [{ severity: "block", category: "test_coverage", file: "src/a.mjs", message: "no test for the new branch" }];

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function emptyRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rks-verdict-mode-"));
  tempDirs.push(dir);
  return dir;
}

/** The verdictMode block as the story writes it: decision comment lines directly above the key. */
function policyText(mode) {
  return [
    "enabled: true",
    "#",
    "# block, by user decision 2026-12-16 (Block on findings): a review whose",
    "# final verdict is block is no longer softened to warn.",
    "# Do not soften this to warn to get past a disputed finding.",
    `verdictMode: ${mode}`,
    "",
    "blockCategories:",
    ...BLOCK_CATEGORIES.map((c) => `  - ${c}`),
    "",
  ].join("\n");
}

function rootWithPolicy(mode) {
  const root = emptyRoot();
  fs.mkdirSync(path.join(root, ".rks"));
  fs.writeFileSync(path.join(root, ".rks", "review-policy.yaml"), policyText(mode));
  return root;
}

describe("verdictMode block review policy", () => {
  it("loadReviewPolicy reads verdictMode block from a policy carrying the decision comment", () => {
    const policy = loadReviewPolicy(rootWithPolicy("block"));
    expect(policy.verdictMode).toBe("block");
    expect(policy.blockCategories).toEqual(BLOCK_CATEGORIES);
  });

  it("computeFinalVerdict keeps a reviewer block with only a test_coverage finding under a verdictMode block policy", () => {
    const blockPolicy = loadReviewPolicy(rootWithPolicy("block"));
    const warnPolicy = loadReviewPolicy(rootWithPolicy("warn"));
    expect(blockPolicy.blockCategories).not.toContain("test_coverage");
    expect(warnPolicy.verdictMode).toBe("warn");
    const kept = computeFinalVerdict({ llmVerdict: "block", allFindings: SOFT_BLOCK, policy: blockPolicy });
    const softened = computeFinalVerdict({ llmVerdict: "block", allFindings: SOFT_BLOCK, policy: warnPolicy });
    expect(kept).toMatchObject({ verdict: "block", downgradedFrom: null });
    expect(softened).toMatchObject({ verdict: "warn", downgradedFrom: "block" });
  });
});

describe("built-in default stays warn", () => {
  it("loadReviewPolicy on a root with no policy file still defaults verdictMode to warn", () => {
    expect(loadReviewPolicy(emptyRoot()).verdictMode).toBe("warn");
  });
});
