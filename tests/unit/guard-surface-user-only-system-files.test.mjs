import { describe, it, expect } from "vitest";
import { GUARD_PATHS, guardWritesNotCleared, isGuardPath } from "../../packages/mcp-rks/src/shared/guard-surface.mjs";
import { isUserOnlySystemFile } from "../../packages/hooks/lib/user-only-system-files.mjs";

// backlog.feat.system-file-signed-apply-rail: guard-surface.mjs never clears a user-only system file in a
// routekit copy, whatever guardWriteAllowance lists; a child is unchanged from the dependency.
const USER_ONLY = [
  "CLAUDE.md",
  "templates/base/CLAUDE.md",
  ".claude/settings.json",
  "docs/CLAUDE.md",
  ".claude/settings.local.json",
  "templates/base/skeleton/.claude/settings.json",
];

describe("guard surface and user-only system files", () => {
  it("in a routekit copy guardWritesNotCleared never clears a user-only path, and a child is unchanged", () => {
    const other = ["packages/mcp-rks/src/x.mjs", ".rks/project.json"];
    const paths = [...USER_ONLY, ...other, "src/app.js"];
    expect(guardWritesNotCleared({ paths, projectKind: "routekit", allowedGuardFiles: [...USER_ONLY, ...other] })).toEqual(USER_ONLY);
    expect(guardWritesNotCleared({ paths, projectKind: "routekit", allowedGuardFiles: ["./CLAUDE.md", "docs//CLAUDE.md"] })).toEqual([...USER_ONLY, ...other]);
    expect(
      guardWritesNotCleared({ paths: ["./CLAUDE.md", "a/../docs/CLAUDE.md"], projectKind: "routekit", allowedGuardFiles: ["CLAUDE.md", "docs/CLAUDE.md"] }),
    ).toEqual(["./CLAUDE.md", "a/../docs/CLAUDE.md"]);
    const childPaths = ["CLAUDE.md", "docs/CLAUDE.md", ".claude/settings.json", "src/app.js", ".rks/project.json"];
    expect(guardWritesNotCleared({ paths: childPaths, projectKind: "child", allowedGuardFiles: childPaths })).toEqual([".claude/settings.json", ".rks/project.json"]);
    expect(guardWritesNotCleared({ paths: childPaths, projectKind: undefined, allowedGuardFiles: childPaths })).toEqual(childPaths);
  });

  it("every user-only path is a guard and system-file.js is in GUARD_PATHS", () => {
    for (const p of [...USER_ONLY, "a/b/CLAUDE.md", "packages/x/.claude/settings.dev.json"]) {
      expect(isUserOnlySystemFile(p), p).toBe(true);
      expect(isGuardPath(p), p).toBe(true);
    }
    expect(GUARD_PATHS).toContain("packages/cli/src/cli/system-file.js");
    expect(isGuardPath("packages/cli/src/cli/system-file.js")).toBe(true);
    expect(isGuardPath("src/app.js")).toBe(false);
  });
});
