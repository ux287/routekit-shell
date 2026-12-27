/**
 * publish() must stop when it cannot enforce the exclude list. Every check reads recorded
 * spawnSync calls. No real subprocess runs: spawnSync is mocked throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { makeTempDir } from "../helpers/tmp.mjs";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: vi.fn() };
});

const { spawnSync } = await import("child_process");
const { publish, applyExclude, generateIncludeArgs } = await import(
  "../../packages/mcp-rks/src/server/publish.mjs"
);

const roots = [];
const EXCLUDED_FILE = "scripts/private.mjs";
const LISTING = ["README.md", EXCLUDED_FILE, "scripts/public.mjs", "notes/canon.a.md"].join("\n") + "\n";
const TRANSFORMS = [{ match: "notes/canon.**", rename: "notes/rks.canon.{rest}" }];
const PROFILES = {
  "glob include": { include: ["scripts/**"] },
  "glob include with exclude": { include: ["scripts/**"], exclude: [EXCLUDED_FILE] },
  "literal include with exclude": { include: ["scripts/"], exclude: [EXCLUDED_FILE] },
  "exclude only": { exclude: [EXCLUDED_FILE] },
};

// Written to the fixture as an unquoted YAML date, which is not text.
const DATE = "__DATE__";

/** JSON is valid YAML. Everything outside printable ASCII is escaped, so YAML reads it back unchanged. */
const ascii = (text) =>
  text.replace(/[^ -~]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function makeRoot(profile, remote = {}) {
  const root = makeTempDir("publish-unenforced");
  roots.push(root);
  fs.mkdirSync(path.join(root, ".routekit"), { recursive: true });
  const config = {
    profiles: { mirror: { description: "fixture", ...profile } },
    remotes: {
      "mirror-remote": {
        url: "git@github.com:example/fixture-mirror.git", profile: "mirror", branch: "main", ...remote,
      },
    },
  };
  const text = ascii(JSON.stringify(config)).replaceAll(JSON.stringify(DATE), "2026-01-01");
  fs.writeFileSync(path.join(root, ".routekit", "publish-profiles.yaml"), text, "utf-8");
  return root;
}

const isGitleaks = (cmd) => path.basename(String(cmd)).startsWith("gitleaks");
const isLsTree = (cmd, args) => cmd === "git" && args[0] === "ls-tree";

/** override(cmd, args, opts) may return a result; otherwise the call succeeds. */
function arm(override = () => undefined) {
  spawnSync.mockImplementation((cmd, rawArgs, opts) => {
    const args = Array.isArray(rawArgs) ? rawArgs : [];
    const own = override(cmd, args, opts);
    if (own) return own;
    if (cmd === "git" && args[0] === "remote" && args[1] === "get-url") {
      return { status: 1, stdout: "", stderr: "not found" };
    }
    if (cmd === "git" && args[0] === "config") return { status: 1, stdout: "", stderr: "" };
    if (isLsTree(cmd, args)) return { status: 0, stdout: LISTING, stderr: "" };
    if (cmd === "git" && args[0] === "archive") {
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.from("") };
    }
    if (cmd === "tar") {
      fs.mkdirSync(path.join(opts.cwd, "scripts"), { recursive: true });
      fs.writeFileSync(path.join(opts.cwd, EXCLUDED_FILE), "private\n");
      fs.writeFileSync(path.join(opts.cwd, "scripts/public.mjs"), "public\n");
    }
    if (isGitleaks(cmd)) {
      fs.writeFileSync(args[args.indexOf("--report-path") + 1], "[]", "utf-8");
    }
    return { status: 0, stdout: "", stderr: "" };
  });
}

const calls = () =>
  spawnSync.mock.calls.map(([cmd, args, opts]) => ({ cmd, args: Array.isArray(args) ? args : [], opts: opts || {} }));
const isExportStep = (c) =>
  c.cmd === "tar" ||
  isGitleaks(c.cmd) ||
  (c.cmd === "git" && ["archive", "init", "add", "commit", "push"].includes(c.args[0]));
const exportSteps = () => calls().filter(isExportStep).map((c) => `${c.cmd} ${c.args[0]}`);
const run = (root, extra = {}) => publish(root, { remote: "mirror-remote", profile: "mirror", ...extra });
const spawnError = (code) => Object.assign(new Error(`spawnSync git ${code}`), { code });

const FAILURES = {
  "exit status 128": () => ({ status: 128, stdout: "", stderr: "fatal: listing-marker" }),
  timeout: () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "", error: spawnError("ETIMEDOUT") }),
  "output too large": () => ({ status: null, stdout: LISTING, stderr: "", error: spawnError("ENOBUFS") }),
  "spawn error with status 0": () => ({ status: 0, stdout: LISTING, stderr: "", error: spawnError("ENOBUFS") }),
};

async function listingFailureOutcomes(extra) {
  const out = [];
  for (const [shape, profile] of Object.entries(PROFILES)) {
    for (const [failure, make] of Object.entries(FAILURES)) {
      spawnSync.mockReset();
      arm((cmd, args) => (isLsTree(cmd, args) ? make() : undefined));
      const r = await run(makeRoot(profile), extra);
      out.push({
        name: `${shape} / ${failure}`,
        ok: r.ok,
        reason: r.reason,
        saysNothingPushed: /nothing was pushed/i.test(String(r.error)),
        steps: exportSteps(),
      });
    }
  }
  return out;
}
const expectedListingFailures = Object.keys(PROFILES).flatMap((shape) =>
  Object.keys(FAILURES).map((failure) => ({
    name: `${shape} / ${failure}`,
    ok: false,
    reason: "head_files_unlisted",
    saysNothingPushed: true,
    steps: [],
  })),
);

beforeEach(() => {
  spawnSync.mockReset();
  arm();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe("publish() when HEAD files cannot be listed", () => {
  it("a publish returns head_files_unlisted and runs no archive, scan, commit or push", async () => {
    const seen = await listingFailureOutcomes({});
    expect(seen).toEqual(expectedListingFailures);
  });

  it("a dry run returns head_files_unlisted for the same failures", async () => {
    const seen = await listingFailureOutcomes({ dryRun: true });
    expect(seen).toEqual(expectedListingFailures);
  });

  it("the error says why the listing failed", async () => {
    arm((cmd, args) => (isLsTree(cmd, args) ? FAILURES["exit status 128"]() : undefined));
    const failed = await run(makeRoot(PROFILES["glob include with exclude"]));
    arm((cmd, args) => (isLsTree(cmd, args) ? FAILURES.timeout() : undefined));
    const timedOut = await run(makeRoot(PROFILES["glob include with exclude"]));
    expect(failed.error).toContain("listing-marker");
    expect(timedOut.error).toMatch(/timed out/i);
  });

  it("a dry run whose rename-plan listing fails reports it instead of an empty plan", async () => {
    const profile = { include: ["README.md"], transforms: TRANSFORMS };
    arm((cmd, args) => (isLsTree(cmd, args) ? FAILURES.timeout() : undefined));
    const result = await run(makeRoot(profile), { dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("head_files_unlisted");
    expect(result.plannedRenames).toBeUndefined();
  });

  it("a dry run never shows an empty plan when only a later listing fails", async () => {
    let listings = 0;
    arm((cmd, args) => {
      if (!isLsTree(cmd, args)) return undefined;
      listings += 1;
      return listings > 1 ? FAILURES.timeout() : undefined;
    });
    const result = await run(makeRoot({ include: ["notes/**"], transforms: TRANSFORMS }), { dryRun: true });
    const honest =
      result.ok === false ? result.reason === "head_files_unlisted" : result.plannedRenames.length === 1;
    expect(listings).toBeGreaterThanOrEqual(1);
    expect(honest).toBe(true);
  });
});

describe("publish() listing calls", () => {
  it("every ls-tree has the large buffer, its 30s limit and the prompt-free environment", async () => {
    await run(makeRoot({ ...PROFILES["glob include with exclude"], transforms: TRANSFORMS }));
    await run(makeRoot({ ...PROFILES["glob include with exclude"], transforms: TRANSFORMS }), { dryRun: true });
    await run(makeRoot({ include: ["README.md"], transforms: TRANSFORMS }), { dryRun: true });
    const listings = calls().filter((c) => isLsTree(c.cmd, c.args));
    const seen = listings.map((c) => [c.opts.maxBuffer, c.opts.timeout, c.opts.env?.GIT_TERMINAL_PROMPT]);
    expect(listings.length).toBeGreaterThanOrEqual(3);
    expect(seen).toEqual(listings.map(() => [512 * 1024 * 1024, 30_000, "0"]));
  });

  it("all limits of a publish with excludes add up to 900s or less", async () => {
    const result = await run(makeRoot(PROFILES["glob include with exclude"]));
    const unbounded = calls().filter((c) => !(Number.isFinite(c.opts.timeout) && c.opts.timeout > 0));
    const total = calls().reduce((sum, c) => sum + c.opts.timeout, 0);
    expect(result.ok).toBe(true);
    expect(unbounded).toEqual([]);
    expect(total).toBeLessThanOrEqual(900_000);
  });
});

describe("publish() when the includes resolve to no files", () => {
  const EMPTY = {
    "glob with no match": { include: ["nothing/**"] },
    "every match excluded": { include: ["scripts/**"], exclude: ["scripts/**"] },
    "every literal excluded": { include: [EXCLUDED_FILE], exclude: [EXCLUDED_FILE] },
    "empty list": { include: [] },
    "empty key": { include: null },
  };

  const FOLDERS = {
    "glob include, exclude with slash": { include: ["scripts/**"], exclude: ["scripts/"] },
    "glob include, exclude without slash": { include: ["scripts/**"], exclude: ["scripts"] },
    "literal include with slash, exclude without": { include: ["notes/"], exclude: ["notes"] },
    "literal include without slash, exclude with": { include: ["notes"], exclude: ["notes/"] },
    "include below the excluded folder": { include: ["notes/sub/"], exclude: ["notes"] },
  };

  async function emptyOutcomes(profiles) {
    const seen = [];
    for (const [name, profile] of Object.entries(profiles)) {
      for (const dryRun of [false, true]) {
        spawnSync.mockReset();
        arm();
        const r = await run(makeRoot(profile), { dryRun });
        seen.push({ name, dryRun, ok: r.ok, reason: r.reason, hasError: Boolean(r.error), steps: exportSteps() });
      }
    }
    return seen;
  }
  const allEmpty = (profiles) =>
    Object.keys(profiles).flatMap((name) =>
      [false, true].map((dryRun) => ({
        name, dryRun, ok: false, reason: "nothing_to_publish", hasError: true, steps: [],
      })),
    );

  it("a publish and a dry run return nothing_to_publish and never archive", async () => {
    expect(await emptyOutcomes(EMPTY)).toEqual(allEmpty(EMPTY));
  });

  it("folder excludes that cover every include also return nothing_to_publish", async () => {
    const seen = await emptyOutcomes(FOLDERS);
    // Controls: a sibling folder, and a folder that is only partly excluded, are not empty.
    const sibling = await run(makeRoot({ include: ["notes-public/"], exclude: ["notes"] }), { dryRun: true });
    const partly = await run(makeRoot({ include: ["notes/"], exclude: ["notes/private/"] }), { dryRun: true });
    expect(seen).toEqual(allEmpty(FOLDERS));
    expect([sibling.ok, partly.ok]).toEqual([true, true]);
  });

  it("a * exclude that ends in / empties the folders it names, and the same rule without / does not", async () => {
    const STARS = {
      "* in the folder name": { include: ["scripts/**"], exclude: ["script*/"] },
      "**/ that means no folder": { include: ["scripts/**"], exclude: ["**/scripts/"] },
      "/**/ after the folder": { include: ["scripts/**"], exclude: ["scripts/**/"] },
    };
    const seen = await emptyOutcomes(STARS);
    const noSlash = await run(makeRoot({ include: ["scripts/**"], exclude: ["script*"] }), { dryRun: true });
    expect(seen).toEqual(allEmpty(STARS));
    expect(noSlash.ok).toBe(true);
  });
});

describe("publish() when an exclude rule cannot be enforced", () => {
  const SHAPES = {
    "glob include": { include: ["scripts/**"] },
    "literal include": { include: ["scripts/"] },
    "exclude only": {},
  };
  const NOT_TEXT = [5, true, null, DATE, { a: "b" }, ["notes"]];
  const BAD_CHARACTERS = ["a?b", "a\\b", "{a", "a}", "{a,b}", "a|b", "a,b", "a;b"];
  const REFUSED = [
    ...NOT_TEXT,
    ...BAD_CHARACTERS,
    "", " ", "   ",
    "/notes", "/", "~/notes", ":!notes", ":(exclude)notes", "C:/notes", "c:/notes",
    "a//b", "notes//", "./notes", "a/./b", "notes/.", ".", "a/../b", "..", "../notes", "notes/../",
    " notes", "notes ", "notes /", "a/ b", "a /b", "\u00a0notes",
    "!(a)", "@(a)", "+(a)", "*(a)",
    "'notes'", '"notes"', "`notes`",
    "a\tb", "a\nb", "a\u0000b", "a\u007fb", "a\u0085b",
    "a\u200bb", "a\u00adb", "\ufeffnotes", "a\u202eb",
    "a\ud800b", "a\udc00b",
  ];

  function namesRule(error, rule) {
    const shown = rule === DATE ? "2026-01-01" : rule;
    const json = JSON.stringify(shown);
    const forms = [json, ascii(json)];
    if (typeof shown === "string" && shown.trim()) forms.push(shown, json.slice(1, -1));
    const text = String(error).toLowerCase();
    return forms.some((f) => text.includes(f.toLowerCase()));
  }

  /** One publish and one dry run per profile shape. Returns what is wrong, and the last error. */
  async function refusalProblems(exclude, badRule) {
    const problems = [];
    let lastError = "";
    for (const [shape, include] of Object.entries(SHAPES)) {
      for (const dryRun of [false, true]) {
        spawnSync.mockReset();
        arm();
        const r = await run(makeRoot({ ...include, exclude }), { dryRun });
        const listings = calls().filter((c) => isLsTree(c.cmd, c.args)).length;
        lastError = String(r.error);
        const good =
          r.ok === false &&
          r.reason === "exclude_rule_unenforceable" &&
          /nothing was pushed/i.test(lastError) &&
          (badRule === undefined || namesRule(r.error, badRule)) &&
          listings === 0 &&
          exportSteps().length === 0;
        if (!good) {
          problems.push(`${JSON.stringify(exclude)} / ${shape} / dryRun ${dryRun}: ${r.reason} ${r.error}`);
        }
      }
    }
    return { problems, lastError };
  }

  it("each refused form is refused for every profile shape, in a publish and a dry run, and is named", async () => {
    const problems = [];
    for (const rule of REFUSED) problems.push(...(await refusalProblems([rule], rule)).problems);
    expect(REFUSED.length).toBeGreaterThan(50);
    expect(problems).toEqual([]);
  });

  it("an exclude that is not a list is refused, while a missing key, null and an empty list are not", async () => {
    const problems = [];
    for (const exclude of ["", "notes/", 0, 5, true, false, { a: "b" }]) {
      problems.push(...(await refusalProblems(exclude)).problems);
    }
    const allowed = [];
    for (const profile of [{}, { exclude: null }, { exclude: [] }]) {
      for (const dryRun of [false, true]) {
        const r = await run(makeRoot({ include: ["scripts/**"], ...profile }), { dryRun });
        allowed.push([r.ok, r.reason]);
      }
    }
    expect(problems).toEqual([]);
    expect(allowed).toEqual(allowed.map(() => [true, undefined]));
  });

  it("one bad rule among good rules is refused in any position", async () => {
    const last = await refusalProblems([EXCLUDED_FILE, "**/*.bak", "/notes"], "/notes");
    const first = await refusalProblems(["/notes", EXCLUDED_FILE], "/notes");
    const middle = await refusalProblems([EXCLUDED_FILE, "/notes", "**/*.bak"], "/notes");
    expect([...last.problems, ...first.problems, ...middle.problems]).toEqual([]);
  });

  it("the error for a refused character says that * can match it", async () => {
    const silent = [];
    for (const rule of BAD_CHARACTERS) {
      const { lastError } = await refusalProblems([rule], rule);
      if (!lastError.includes("*")) silent.push(rule);
    }
    expect(silent).toEqual([]);
  });

  it("a suppressed or blocked remote with a bad rule gives its own result and makes no spawns", async () => {
    const seen = [];
    const spawned = [];
    for (const enabled of [false, "no"]) {
      for (const dryRun of [false, true]) {
        spawnSync.mockReset();
        arm();
        const bad = await run(makeRoot({ exclude: ["/notes"] }, { enabled }), { dryRun });
        const clean = await run(makeRoot({ exclude: [EXCLUDED_FILE] }, { enabled }), { dryRun });
        spawned.push(calls().length);
        seen.push([bad.ok, bad.suppressed === true || bad.blocked === true, JSON.stringify(bad) === JSON.stringify(clean)]);
      }
    }
    expect(seen).toEqual(seen.map(() => [false, true, true]));
    expect(spawned).toEqual([0, 0, 0, 0]);
  });

  it("every rule of the shipped profiles and every plain name is accepted", async () => {
    const repo = fileURLToPath(new URL("../../", import.meta.url));
    const templates = fs
      .readdirSync(path.join(repo, "templates"), { recursive: true })
      .filter((p) => path.basename(p) === "publish-profiles.yaml");
    const files = [".routekit/publish-profiles.yaml", ...templates.map((p) => path.join("templates", p))];
    const lists = files.flatMap((f) =>
      Object.values(yaml.load(fs.readFileSync(path.join(repo, f), "utf8")).profiles).map((p) => p.exclude),
    );
    const plain = [
      "[id]/**", "(group)/a.md", "a b.md", "#*#", ".git/", "!README.md", "a$b", "a+b", "a^b", "a@b", "a~b",
      "**/*~", "a]b", "packages/*/private/", "**/private/", "notes/**/", "..notes", ".rks/", "\u00e9.md",
    ];
    const refused = [];
    for (const exclude of [...lists, ...plain.map((rule) => [rule])]) {
      const r = await run(makeRoot(exclude === undefined ? {} : { exclude }), { dryRun: true });
      if (r.ok !== true) refused.push(`${JSON.stringify(exclude)}: ${r.error}`);
    }
    expect(templates).toContain(path.join("generic", ".routekit", "publish-profiles.yaml"));
    expect(lists.flat().length).toBeGreaterThan(20);
    expect(refused).toEqual([]);
  });
});

describe("direct calls keep their results", () => {
  it("applyExclude and generateIncludeArgs do not gain folder matching", () => {
    const root = makeRoot({});
    const paths = ["notes/a.md", "notes", "notes/"];
    expect(applyExclude(paths, ["notes/"])).toEqual(["notes/a.md", "notes"]);
    expect(applyExclude(paths, ["notes"])).toEqual(["notes/a.md", "notes/"]);
    const accent = "é.md".normalize("NFC");
    const others = ["packages/a/private/x.mjs", "notes/a\nb.md", accent];
    expect(applyExclude(others, ["packages/*/private/", "notes/**", accent.normalize("NFD"), "/notes"])).toEqual(others);
    expect(generateIncludeArgs({ include: ["notes/"], exclude: ["notes"] }, root)).toEqual(["notes/"]);
    for (const exclude of [["notes/"], ["notes"]]) {
      expect(generateIncludeArgs({ include: ["notes/**"], exclude }, root)).toEqual(["notes/canon.a.md"]);
      expect(generateIncludeArgs({ include: ["notes/**"], exclude })).toEqual(["notes/**"]);
    }
    arm((cmd, args) => (isLsTree(cmd, args) ? FAILURES["exit status 128"]() : undefined));
    expect(generateIncludeArgs({ include: ["scripts/**", EXCLUDED_FILE], exclude: [EXCLUDED_FILE] }, root)).toEqual(["scripts/**"]);
  });
});

describe("publish() when an excluded file cannot be removed", () => {
  function blockRemoval(act) {
    for (const name of ["rmSync", "unlinkSync"]) {
      const original = fs[name].bind(fs);
      vi.spyOn(fs, name).mockImplementation((target, ...rest) =>
        String(target).endsWith(path.join("publish-tmp", EXCLUDED_FILE)) ? act() : original(target, ...rest),
      );
    }
  }
  const scanOrLater = () =>
    exportSteps().filter((s) => !s.startsWith("git archive") && !s.startsWith("tar "));

  it("a removal error stops before the scan and push, and names the file", async () => {
    blockRemoval(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    const result = await run(makeRoot(PROFILES["literal include with exclude"]));
    expect(result.ok).toBe(false);
    expect(result.error).toContain(EXCLUDED_FILE);
    expect(exportSteps()).toContain("tar -xf");
    expect(scanOrLater()).toEqual([]);
  });

  it("a removal that leaves the file in place also stops", async () => {
    blockRemoval(() => undefined);
    const result = await run(makeRoot(PROFILES["literal include with exclude"]));
    expect(result.ok).toBe(false);
    expect(result.error).toContain(EXCLUDED_FILE);
    expect(exportSteps()).toContain("tar -xf");
    expect(scanOrLater()).toEqual([]);
  });
});
