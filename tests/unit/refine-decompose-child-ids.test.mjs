/**
 * Tests formerly covering the decompose handler's child-ID slugs. The handler,
 * isValidKebabSlug and deriveSlugFromACs were retired by
 * backlog.feat.governor-state-machine-p3 (D-4); only the plan-staging tests remain.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("plan-staging suggestion — size is tractability, not a sibling split (backlog.feat.reconcile-story-sizing-po-arch-planner)", () => {
  const src = readSource("packages/mcp-rks/src/server/refine.mjs");

  it("size/tractability pressure surfaces a plan_staging suggestion (not a decompose suggestion)", () => {
    expect(src).toContain('type: "plan_staging"');
  });

  it("the plan-staging hint directs to a multi-step plan and reserves siblings for an independent-concern break", () => {
    // Bounded by the emit block's own terminator, NOT by a fixed byte count. The
    // previous `slice(idx, idx + 400)` broke the moment a field was added ahead of
    // the hint — backlog.fix.refine-plan-staging-advisory-channel added
    // `applicable` / `applicableReason` and pushed the hint past the window,
    // reddening a test whose subject had not changed at all.
    const idx = src.indexOf('type: "plan_staging"');
    expect(idx).toBeGreaterThan(-1);
    const end = src.indexOf("});", idx);
    expect(end, "emit block terminator not found after the plan_staging type").toBeGreaterThan(idx);
    const suggestion = src.slice(idx, end);
    expect(suggestion).toMatch(/multi-step plan|staged commits|refine-in-place/);
    expect(suggestion).toMatch(/independent-concern break/);
  });
});
