/**
 * backlog.fix.offrail-git-read-secret-path-case-insensitive: isSecretPath compares the basename
 * case-insensitively. Unit tier: no filesystem, no spawn.
 */
import { describe, it, expect } from "vitest";
import { isSecretPath } from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

const asMap = (list) => Object.fromEntries(list.map((p) => [p, isSecretPath(p)]));
const allAs = (list, value) => Object.fromEntries(list.map((p) => [p, value]));

describe("offrail git read secret path case", () => {
  it("isSecretPath compares the basename case-insensitively and keeps every non-secret path non-secret", () => {
    const upper = [".ENV", "sub/.Env", ".ENV.LOCAL", ".env.Production"];
    const current = [".env", "sub/.env", ".env.local", "a/b/.env.production"];
    const notSecret = [".envrc", "env", "a.env", "sub/env.local", ".environment", ".ENVRC", "ENV"];
    expect(asMap(upper)).toEqual(allAs(upper, true));
    expect(asMap(current)).toEqual(allAs(current, true));
    expect(asMap(notSecret)).toEqual(allAs(notSecret, false));
  });
});
