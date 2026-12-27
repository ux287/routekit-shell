import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const ROOT = join(fileURLToPath(import.meta.url), "../../..");
const ciSrc = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
const ci = yaml.load(ciSrc);

describe("ci.yml — unit-tests job", () => {
  it("has a unit-tests job", () => {
    expect(ci.jobs["unit-tests"]).toBeDefined();
  });

  it("unit-tests job runs the vitest unit config via scripts/vitest-runner.mjs", () => {
    // Tier 1 (notes/research.2026.06.15.test-suite-bloat-audit-and-tier-redesign.md §6):
    // the step previously ran `npm run test:unit` (which invoked the runner) but
    // now invokes the runner directly so the matrix shard arg can be passed via
    // `--shard=${{ matrix.shard }}/2`. We pin the runner + the unit config + the
    // shard flag, all of which together prove the unit suite is being executed.
    const steps = ci.jobs["unit-tests"].steps;
    const testStep = steps.find(s => s.run && s.run.includes("vitest-runner.mjs"));
    expect(testStep).toBeDefined();
    expect(testStep.run).toContain("scripts/vitest-runner.mjs");
    expect(testStep.run).toContain("vitest.config.unit.mjs");
    expect(testStep.run).toContain("--shard=");
  });

  it("unit-tests job triggers on push and PR to main and staging", () => {
    const branches = [
      ...(ci.on?.push?.branches ?? []),
      ...(ci.on?.pull_request?.branches ?? []),
    ];
    expect(branches).toContain("main");
    expect(branches).toContain("staging");
  });
});

describe("ci.yml — sharding comment accuracy", () => {
  // PERMANENT. These two assertions guard the comment correction, which survives the
  // revert of the temporary diagnostic instrumentation. That instrumentation and its
  // dedicated test file were removed together by
  // backlog.fix.revert-ci-unit-shard-probe, once the allocator behind the
  // unit-shard SIGTERM was identified by 54602ef4.
  it("no longer claims the unit suite shards alphabetically", () => {
    expect(ciSrc).not.toContain("alphabetically");
    expect(ciSrc).toContain("The unit suite is sharded 2-way.");
  });

  it("cites run 31462012004 as the disproof and states the partition rule is not established", () => {
    expect(ciSrc).toContain("31462012004");
    expect(ciSrc).toMatch(/not established/i);
  });
});

describe("ci.yml — unit-tests run block structural integrity", () => {
  // RE-HOMED from the deleted diagnostic test file, which held the only assertion
  // that this workflow parses at all. Removing multi-line shell (nested single and
  // double quotes) from a `run:` block is the highest-probability mechanical
  // failure of that revert, so the guard must outlive the thing it guarded.
  //
  // The module-scope yaml.load above would already throw on a broken file and redden
  // this whole suite — this states the guarantee explicitly rather than leaving it
  // incidental to import order.
  const unitStep = () =>
    ci.jobs["unit-tests"].steps.find((s) => s.run && s.run.includes("vitest-runner.mjs"));

  it("parses as YAML and resolves a non-empty unit-tests steps array", () => {
    expect(() => yaml.load(ciSrc)).not.toThrow();
    const steps = ci.jobs["unit-tests"].steps;
    expect(Array.isArray(steps)).toBe(true);
    expect(steps.length).toBeGreaterThan(0);
  });

  it("leaves no orphaned subshell or backgrounding operator behind", () => {
    const step = unitStep();
    expect(step).toBeDefined();
    // The removed loop was wrapped in a `(` ... `) &` pair sitting ~17 lines apart.
    // Orphaning either half is the specific way this edit breaks the step.
    const opens = (step.run.match(/\(/g) || []).length;
    const closes = (step.run.match(/\)/g) || []).length;
    expect(opens).toBe(closes);
    expect(step.run).not.toMatch(/\)\s*&\s*$/m);
  });

  it("carries no residue of the removed diagnostic instrumentation", () => {
    const run = unitStep().run;
    expect(run).not.toContain("[probe]");
    expect(run).not.toMatch(/while\s+true/);
    expect(run).not.toMatch(/ps\s+-eo/);
    expect(run).not.toMatch(/pgrep/);
    expect(run).not.toMatch(/free\s+-m/);
    // The shard stagger existed ONLY to separate the two shards' sampling curves.
    // With no sampling it is pure CI latency — ~180s on shard 2 against a 17s suite.
    expect(ciSrc).not.toMatch(/\*\s*180/);
  });

  it("preserves the vitest JSON report plumbing the /ci skill depends on", () => {
    const steps = ci.jobs["unit-tests"].steps;
    expect(unitStep().env?.ROUTEKIT_VITEST_JSON_OUTPUT).toBeTruthy();
    const summary = steps.find((s) => s.run && s.run.includes("analyze-vitest-report.mjs"));
    expect(summary).toBeDefined();
    const upload = steps.find((s) => s.name === "Upload vitest JSON report");
    expect(upload).toBeDefined();
    expect(upload.with.name).toContain("vitest-unit-report");
    expect(upload.with.path).toContain(".rks/test-reports/");
  });
});

describe("ci.yml — unit-tier steps report every failure", () => {
  // backlog.fix.ci-unit-tier-reports-every-failure: vitest.config.unit.mjs keeps bail: 1 for local
  // fast-fail; CI passes --bail=0 on every step that runs that config, so a shard lists every failure.
  const allSteps = () => Object.values(ci.jobs).flatMap((job) => (Array.isArray(job.steps) ? job.steps : []));
  const unitConfigSteps = () =>
    allSteps().filter((s) => typeof s.run === "string" && s.run.includes("vitest.config.unit.mjs"));
  const tokensOf = (run) => run.trim().split(/\s+/);

  // backlog.fix.ci-unit-tier-masking-guard-single-command: ONE shared masking check, in two layers.
  // Syntax layer: every line the shell can receive from a unit-config run (the allowlisted expression
  // expanded to each literal matrix value) is one plain node/npx command with no shell syntax.
  // Pin layer: each unit-config step runs exactly one of the two pinned commands, once, in an owning
  // job whose needs, if, runs-on, timeout, strategy, keys and preceding steps match. A syntax denylist
  // cannot prove that a line runs the unit suite (quoting, extra vitest flags, node -e), which is why
  // the pin layer exists; the syntax layer is kept so each violation names the route that bit.
  // The real-ci.yml tests and every witness call checkUnitTierMasking; no witness re-implements it.
  const UNIT_CONFIG = "vitest.config.unit.mjs";
  // Shell control, substitution, negation, quoting, escape, brace, glob, tilde and comment characters.
  const SHELL_METACHARS = ["|", ";", "&", "`", "$", "(", ")", "<", ">", "!", "'", '"', "\\", "{", "}", "*", "?", "[", "]", "~", "#"];
  // Characters a shell, runner or editor may treat as a line break (LF, CR, VT, FF, NEL, LS, PS); none
  // may survive expansion. Held as code points so no line-separator character appears in the source.
  const LINE_BREAK_CODES = [0x0a, 0x0d, 0x0b, 0x0c, 0x85, 0x2028, 0x2029];
  const hasLineBreak = (line) => [...line].some((ch) => LINE_BREAK_CODES.includes(ch.codePointAt(0)));
  const MASKING_BUILTINS = ["set", "exit", "trap", "true", ":", "eval", "exec", "source", ".", "command", "builtin", "shopt", "return"];
  const hasKey = (obj, key) =>
    obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
  // GitHub substitutes an expression's VALUE into the script before the shell runs, so only the
  // expressions on this exact allowlist (the one the real ci.yml unit-config runs use) are expanded,
  // to every literal value their matrix key can take, and those values must be positive integers
  // (rule matrix-value). Any other expression stays in the line, where rule run-expression (and the
  // "$", "{" and "}" of shell-metachar) reports it.
  const ALLOWED_RUN_EXPRESSIONS = new Map([["${{ matrix.shard }}", "shard"]]);
  const isSafeMatrixValue = (value) => Number.isInteger(value) && value > 0;
  // Every literal value a matrix key can take: the key's own array plus every include entry setting it.
  // null when the matrix or the key is not literal YAML (for example a fromJSON expression), or absent.
  const matrixValuesOf = (job, key) => {
    const matrix = job && job.strategy ? job.strategy.matrix : undefined;
    if (matrix === null || typeof matrix !== "object" || Array.isArray(matrix)) return null;
    const values = [];
    if (hasKey(matrix, key)) {
      if (!Array.isArray(matrix[key])) return null;
      values.push(...matrix[key]);
    }
    if (hasKey(matrix, "include")) {
      if (!Array.isArray(matrix.include)) return null;
      for (const entry of matrix.include) if (hasKey(entry, key)) values.push(entry[key]);
    }
    return values.length > 0 ? values : null;
  };
  // Every concrete line the shell can receive. GitHub substitutes an allowlisted expression's VALUE
  // before the shell runs, so each one the run holds is replaced by each literal value its matrix key
  // can take (by "" when it has none, which matrix-value reports) and is never deleted; then one
  // trailing newline (the `run: |` block-scalar terminator) is removed. The syntax rules check every line.
  const expandRun = (run, job) => {
    let lines = [run];
    for (const [expr, key] of ALLOWED_RUN_EXPRESSIONS) {
      if (!run.includes(expr)) continue;
      const values = matrixValuesOf(job, key) ?? [""];
      lines = lines.flatMap((line) => values.map((value) => line.split(expr).join(String(value))));
    }
    return lines.map((line) => line.replace(/\n$/, ""));
  };
  // The one job-level if an owning job may carry (ci.yml today); any other value can skip the unit tier.
  const OWNING_JOB_IF = "needs.sha-guard.outputs.skip != 'true'";
  // The one needs an owning job may carry (ci.yml today); a needs on a skipped or failing job skips it.
  const OWNING_JOB_NEEDS = "sha-guard";
  // Key allowlists. A key outside them is refused unless it has its own rule (kept apart so each
  // violation names one rule). env on the workflow root or an owning job is refused here; env NAMES
  // and VALUES on a unit-config step are pinned per step by backlog.fix.ci-unit-tier-masking-guard-env-keys.
  const WORKFLOW_KEYS = ["name", "on", "jobs"];
  const OWNING_JOB_KEYS = ["name", "runs-on", "needs", "if", "timeout-minutes", "strategy", "steps"];
  const JOB_KEYS_WITH_OWN_RULE = ["continue-on-error", "defaults"];
  const UNIT_STEP_KEYS = ["name", "env", "run"];
  const STEP_KEYS_WITH_OWN_RULE = ["shell", "if", "continue-on-error"];
  // backlog.fix.ci-unit-tier-masking-guard-env-keys: env is pinned exactly, per unit-config step. Each
  // unit-tier pin below carries the env ci.yml sets on that step today, copied verbatim; a deliberate edit
  // to that env in ci.yml must update the pin here in the same change. On a step that claims a pin, every
  // env name outside that pin is refused (env-key: BASH_ENV, ENV, SHELLOPTS, BASHOPTS, BASH_FUNC_*%%, PATH,
  // NODE_OPTIONS, a name pinned only on the other step, any other name), and every pinned name whose value
  // is missing or not strictly equal (===) to the pinned string is refused (env-value; numbers, booleans
  // and null fail). ci.yml sets no env on the workflow root or an owning job, so every name there is
  // env-key, on top of workflow-key / job-key. An env that is not a plain mapping is env-shape.
  const PINNED_LINUX_ENV = {
    ROUTEKIT_VITEST_JSON_OUTPUT: ".rks/test-reports/vitest-unit-${{ github.run_id }}-shard${{ matrix.shard }}.json",
    ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub",
  };
  const PINNED_MAC_ENV = { ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub" };
  const isEnvMapping = (env) => env !== null && typeof env === "object" && !Array.isArray(env);
  const checkEnvAbsent = (flag, holder, where) => {
    if (!hasKey(holder, "env")) return;
    if (!isEnvMapping(holder.env)) {
      flag("env-shape", where, "env is not a mapping");
      return;
    }
    for (const name of Object.keys(holder.env)) flag("env-key", where, name);
  };
  // Every env failure on a pinned step is a failure against that pin, so it also carries `update`: the pin,
  // the ci.yml location and the pin entry to update. `where` and `detail` are unchanged (detail is the env
  // name for env-key and env-value, "env is not a mapping" for env-shape); the pin reference decides nothing.
  const checkStepEnv = (flag, step, where, pinnedEnv, { pinOf, n, stepAt }) => {
    const update = (loc, entry) => `${pinOf}: update ci.yml ${stepAt}.${loc}; pin entry ${entry}`;
    if (hasKey(step, "env") && !isEnvMapping(step.env)) {
      flag("env-shape", where, "env is not a mapping", update("env", `UNIT_TIER_PINS[${n}].env`));
      return;
    }
    const env = hasKey(step, "env") ? step.env : {};
    for (const name of Object.keys(env)) {
      if (!hasKey(pinnedEnv, name)) flag("env-key", where, name, update(`env.${name}`, `UNIT_TIER_PINS[${n}].env`));
    }
    for (const [name, value] of Object.entries(pinnedEnv)) {
      if (!hasKey(env, name) || env[name] !== value) {
        flag("env-value", where, name, update(`env.${name}`, `UNIT_TIER_PINS[${n}].env.${name}`));
      }
    }
  };
  // Order-independent identity for parsed YAML values: object keys sorted, undefined members dropped.
  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
    }
    return String(JSON.stringify(value));
  };
  // The two unit-tier commands, pinned verbatim with the owning job's runs-on, timeout and strategy and
  // the steps that run before the unit step (where a $GITHUB_ENV write or a config rewrite would go).
  // A deliberate edit to either owning job in ci.yml must update its pin here in the same change.
  const PINNED_LINUX_RUN =
    "node scripts/vitest-runner.mjs --timeout 3600000 --config vitest.config.unit.mjs --bail=0 --shard=${{ matrix.shard }}/2";
  const PINNED_MAC_RUN = "npx vitest run --config vitest.config.unit.mjs --bail=0 claude-cli plan-worker";
  const PINNED_SETUP_NODE = { name: "Setup Node.js", uses: "actions/setup-node@v4", with: { "node-version": "22", cache: "npm" } };
  const PINNED_NPM_CI = { name: "Install dependencies", run: "npm ci" };
  const PINNED_HOOKS_CHECK_RUN = [
    'if [ ! -d ".routekit/hooks" ]; then',
    '  echo "::error::FATAL: .routekit/hooks/ directory is missing!"',
    '  echo "This directory contains critical guardrails infrastructure."',
    '  echo "If this was intentional, this check must be updated."',
    "  exit 1",
    "fi",
    'echo "✓ Guardrails hooks directory present"',
    "",
  ].join("\n");
  const UNIT_TIER_PINS = [
    {
      id: "linux-unit-tier",
      run: PINNED_LINUX_RUN,
      env: PINNED_LINUX_ENV,
      runsOn: "ubuntu-latest",
      timeoutMinutes: 60,
      strategy: { "fail-fast": false, matrix: { shard: [1, 2] } },
      stepsBefore: [
        { uses: "actions/checkout@v4", with: { "fetch-depth": 0 } },
        { name: "Verify guardrails hooks exist", run: PINNED_HOOKS_CHECK_RUN },
        PINNED_SETUP_NODE,
        PINNED_NPM_CI,
        { name: "Verify test files named in workflows exist", run: "node scripts/check-workflow-test-paths.mjs" },
      ],
    },
    {
      id: "macos-unit-tier",
      run: PINNED_MAC_RUN,
      env: PINNED_MAC_ENV,
      runsOn: "macos-latest",
      timeoutMinutes: 30,
      strategy: undefined,
      stepsBefore: [{ uses: "actions/checkout@v4" }, PINNED_SETUP_NODE, PINNED_NPM_CI],
    },
  ];
  const checkUnitTierMasking = (workflow) => {
    const violations = [];
    // `update` is given only for env failures on a pinned step (see checkStepEnv); every other violation keeps
    // exactly { rule, where, detail }.
    const flag = (rule, where, detail, update) =>
      violations.push(update === undefined ? { rule, where, detail } : { rule, where, detail, update });
    if (hasKey(workflow, "defaults")) flag("workflow-defaults", "workflow", "workflow root declares defaults");
    for (const key of workflow !== null && typeof workflow === "object" ? Object.keys(workflow) : []) {
      if (!WORKFLOW_KEYS.includes(key) && key !== "defaults") flag("workflow-key", "workflow", key);
    }
    checkEnvAbsent(flag, workflow, "workflow");
    const jobs = hasKey(workflow, "jobs") && workflow.jobs && typeof workflow.jobs === "object" ? workflow.jobs : {};
    // Owning jobs are found by structure (the job whose steps array contains the step), never by job name.
    const pairs = [];
    for (const [jobId, job] of Object.entries(jobs)) {
      const steps = job && Array.isArray(job.steps) ? job.steps : [];
      for (const step of steps) {
        if (step && typeof step.run === "string" && step.run.includes(UNIT_CONFIG)) pairs.push({ jobId, step });
      }
    }
    const ownerIds = [...new Set(pairs.map((p) => p.jobId))];
    if (pairs.length !== 2 || ownerIds.length !== 2) {
      flag("owning-jobs", "workflow", `expected 2 owning-job/step pairs in 2 distinct jobs, found ${pairs.length} in ${ownerIds.length}`);
    }
    for (const jobId of ownerIds) {
      if (hasKey(jobs[jobId], "continue-on-error")) flag("job-continue-on-error", jobId, "owning job declares continue-on-error");
      if (hasKey(jobs[jobId], "defaults")) flag("job-defaults", jobId, "owning job declares defaults");
      if (hasKey(jobs[jobId], "if") && jobs[jobId].if !== OWNING_JOB_IF) {
        flag("job-if", jobId, `owning job if is ${JSON.stringify(jobs[jobId].if)}`);
      }
      if (jobs[jobId].needs !== OWNING_JOB_NEEDS) {
        flag("job-needs", jobId, `owning job needs is ${JSON.stringify(jobs[jobId].needs)}`);
      }
      checkEnvAbsent(flag, jobs[jobId], jobId);
      for (const key of Object.keys(jobs[jobId])) {
        if (!OWNING_JOB_KEYS.includes(key) && !JOB_KEYS_WITH_OWN_RULE.includes(key)) flag("job-key", jobId, key);
      }
    }
    const claimed = new Set();
    for (const { jobId, step } of pairs) {
      const where = `${jobId}: ${step.name ?? step.run}`;
      if (hasKey(step, "shell")) flag("step-shell", where, "step declares shell");
      if (hasKey(step, "if")) flag("step-if", where, "step declares if");
      if (hasKey(step, "continue-on-error")) flag("step-continue-on-error", where, "step declares continue-on-error");
      for (const key of Object.keys(step)) {
        if (!UNIT_STEP_KEYS.includes(key) && !STEP_KEYS_WITH_OWN_RULE.includes(key)) flag("step-key", where, key);
      }
      for (const line of expandRun(step.run, jobs[jobId])) {
        if (hasLineBreak(line)) flag("multi-line", where, "expanded run is not a single line");
        if (line.includes("${{")) flag("run-expression", where, "run holds a GitHub expression outside the allowlist");
        for (const ch of SHELL_METACHARS) {
          if (line.includes(ch)) flag("shell-metachar", where, ch);
        }
        const tokens = line.trim().split(/\s+/);
        if (tokens[0] !== "node" && tokens[0] !== "npx") flag("first-token", where, tokens[0]);
        for (const token of tokens) {
          // Quotes and backslashes are removed before comparing, so 'exit, "true" and \exit still match.
          if (MASKING_BUILTINS.includes(token.replace(/['"\\]/g, ""))) flag("builtin-token", where, token);
        }
      }
      for (const [expr, key] of ALLOWED_RUN_EXPRESSIONS) {
        if (!step.run.includes(expr)) continue;
        const values = matrixValuesOf(jobs[jobId], key);
        if (values === null) {
          flag("matrix-value", where, `matrix.${key} has no literal values`);
          continue;
        }
        for (const value of values) {
          if (!isSafeMatrixValue(value)) flag("matrix-value", where, `matrix.${key}: ${JSON.stringify(value)}`);
        }
      }
      // Pin layer: the run must be exactly one pinned command, claimed once, in a job matching that pin.
      // Messages only: pin.id, the pin index n and the step's ci.yml path stepAt name a failure; none decides a match.
      const stepAt = `jobs.${jobId}.steps[${jobs[jobId].steps.indexOf(step)}]`;
      const pin = UNIT_TIER_PINS.find((p) => p.run === step.run.replace(/\n$/, ""));
      if (!pin) {
        const compared = UNIT_TIER_PINS.map((p) => p.id).join(", ");
        flag(
          "run-pinned",
          where,
          `run is not one of the pinned unit-tier commands; update ci.yml ${stepAt}.run (compared with pins ${compared})`,
        );
        continue;
      }
      const n = UNIT_TIER_PINS.indexOf(pin);
      const pinOf = `pin ${pin.id} (UNIT_TIER_PINS[${n}])`;
      if (claimed.has(pin)) {
        flag("run-pinned", where, `pinned command already run by another unit-config step; ${pinOf}: update ci.yml ${stepAt}.run`);
        continue;
      }
      claimed.add(pin);
      checkStepEnv(flag, step, where, pin.env, { pinOf, n, stepAt });
      const job = jobs[jobId];
      if (job["runs-on"] !== pin.runsOn) {
        const actual = JSON.stringify(job["runs-on"]);
        flag("job-runs-on", jobId, `${pinOf}: ci.yml jobs.${jobId}.runs-on is ${actual}, pinned ${JSON.stringify(pin.runsOn)}`);
      }
      if (job["timeout-minutes"] !== pin.timeoutMinutes) {
        const actual = JSON.stringify(job["timeout-minutes"]);
        flag(
          "job-timeout",
          jobId,
          `${pinOf}: ci.yml jobs.${jobId}.timeout-minutes is ${actual}, pinned ${JSON.stringify(pin.timeoutMinutes)}`,
        );
      }
      if (canonical(job.strategy) !== canonical(pin.strategy)) {
        flag("job-strategy", jobId, `${pinOf}: ci.yml jobs.${jobId}.strategy differs from UNIT_TIER_PINS[${n}].strategy`);
      }
      const before = job.steps.slice(0, job.steps.indexOf(step));
      if (canonical(before) !== canonical(pin.stepsBefore)) {
        // The whole-array comparison above decides; the first differing index is located for the message only.
        const count = Math.max(before.length, pin.stepsBefore.length);
        const differs = (k) => canonical(before[k]) !== canonical(pin.stepsBefore[k]);
        const i = [...Array(count).keys()].find(differs) ?? count - 1;
        const pinned = pin.stepsBefore[i];
        const shared =
          pinned === PINNED_SETUP_NODE
            ? " (PINNED_SETUP_NODE)"
            : pinned === PINNED_NPM_CI
              ? " (PINNED_NPM_CI)"
              : pinned?.run === PINNED_HOOKS_CHECK_RUN
                ? " (run: PINNED_HOOKS_CHECK_RUN)"
                : "";
        const entry =
          i < pin.stepsBefore.length
            ? `UNIT_TIER_PINS[${n}].stepsBefore[${i}]${shared}`
            : `UNIT_TIER_PINS[${n}].stepsBefore (no pinned step at index ${i})`;
        flag(
          "job-steps-before",
          jobId,
          `${pinOf}: ci.yml jobs.${jobId}.steps[${i}] differs from ${entry}; ${before.length} steps before the unit step, pinned ${pin.stepsBefore.length}`,
        );
      }
    }
    return { pairs, violations };
  };
  const MAC_JOB = "macos-claude-cli-process-tests";
  const cloneCi = () => structuredClone(ci);
  const unitStepIn = (workflow, jobId) =>
    workflow.jobs[jobId].steps.find((s) => typeof s.run === "string" && s.run.includes(UNIT_CONFIG));
  const withUnitRun = (jobId, edit) => {
    const workflow = cloneCi();
    const step = unitStepIn(workflow, jobId);
    step.run = edit(step.run);
    return workflow;
  };
  const rulesOf = (workflow) => checkUnitTierMasking(workflow).violations.map((v) => v.rule);
  // Sorted, de-duplicated rule ids. Witnesses assert the EXACT set, so a catch-all or over-broad rule fails them.
  const ruleSetOf = (workflow) => [...new Set(rulesOf(workflow))].sort();

  it("the unit-tests vitest-runner step passes --bail=0", () => {
    const step = ci.jobs["unit-tests"].steps.find((s) => s.run && s.run.includes("vitest-runner.mjs"));
    expect(step).toBeDefined();
    const tokens = tokensOf(step.run);
    expect(tokens).toContain("vitest.config.unit.mjs");
    expect(tokens).toContain("--bail=0");
  });

  it("the macOS claude-cli plan-worker step passes --bail=0", () => {
    const mac = Object.values(ci.jobs).find((j) => String(j["runs-on"] || "").startsWith("macos"));
    expect(mac).toBeDefined();
    const step = mac.steps.find((s) => typeof s.run === "string" && s.run.includes("vitest.config.unit.mjs"));
    expect(step).toBeDefined();
    const tokens = tokensOf(step.run);
    expect(tokens).toContain("plan-worker");
    expect(tokens).toContain("--bail=0");
  });

  it("only the steps that run vitest.config.unit.mjs carry a bail flag, exactly two of them", () => {
    const steps = unitConfigSteps();
    expect(steps).toHaveLength(2);
    for (const s of steps) expect(tokensOf(s.run)).toContain("--bail=0");
    const bailSteps = allSteps().filter((s) => typeof s.run === "string" && /--bail/.test(s.run));
    expect(bailSteps).toEqual(steps);
  });

  it("vitest.config.unit.mjs keeps bail 1 for local runs", () => {
    const src = readFileSync(join(ROOT, "vitest.config.unit.mjs"), "utf8");
    expect(src).toMatch(/^\s*bail:\s*1,\s*$/m);
  });

  it("a failing unit-tier step still fails its job (no continue-on-error, no exit-status masking)", () => {
    const steps = unitConfigSteps();
    expect(steps).toHaveLength(2);
    for (const s of steps) {
      expect(s["continue-on-error"]).toBeUndefined();
      expect(s.run).not.toMatch(/\|\|\s*true/);
      expect(s.run).not.toMatch(/exit\s+0/);
    }
    expect(ci.jobs["unit-tests"]["continue-on-error"]).toBeUndefined();
  });

  it("the stricter masking check reports no violation on the current ci.yml", () => {
    expect(checkUnitTierMasking(ci).violations).toEqual([]);
  });

  it("the masking check finds exactly two owning-job/step pairs in two distinct jobs", () => {
    const { pairs } = checkUnitTierMasking(ci);
    expect(pairs).toHaveLength(2);
    expect(pairs.map((p) => p.jobId).sort()).toEqual([MAC_JOB, "unit-tests"].sort());
    expect(new Set(pairs.map((p) => p.jobId)).size).toBe(2);
    expect(pairs.map((p) => p.step)).toEqual(unitConfigSteps());
  });

  it("owning jobs are found by structure, not by job name", () => {
    const workflow = cloneCi();
    const renamed = {};
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const key = jobId === "unit-tests" ? "renamed-linux-unit" : jobId === MAC_JOB ? "renamed-macos-unit" : jobId;
      renamed[key] = job;
    }
    workflow.jobs = renamed;
    expect(workflow.jobs["unit-tests"]).toBeUndefined();
    expect(workflow.jobs[MAC_JOB]).toBeUndefined();
    const { pairs, violations } = checkUnitTierMasking(workflow);
    expect(pairs).toHaveLength(2);
    expect(pairs.map((p) => p.jobId).sort()).toEqual(["renamed-linux-unit", "renamed-macos-unit"]);
    expect(violations).toEqual([]);
  });

  it("the allowlisted matrix.shard expression is expanded to every literal matrix value before the check", () => {
    const linux = unitStepIn(ci, "unit-tests");
    expect(linux.run).toContain("${{ matrix.shard }}");
    expect(linux.run.endsWith("/2\n")).toBe(true);
    expect(expandRun(linux.run, ci.jobs["unit-tests"])).toEqual([
      "node scripts/vitest-runner.mjs --timeout 3600000 --config vitest.config.unit.mjs --bail=0 --shard=1/2",
      "node scripts/vitest-runner.mjs --timeout 3600000 --config vitest.config.unit.mjs --bail=0 --shard=2/2",
    ]);
    expect(expandRun(unitStepIn(ci, MAC_JOB).run, ci.jobs[MAC_JOB])).toEqual([PINNED_MAC_RUN]);
  });

  it("masking witness - a pipe to tee is reported as shell-metachar", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `${run} | tee unit.log`))).toEqual(["run-pinned", "shell-metachar"]);
  });

  it("masking witness - a semicolon command list is reported as shell-metachar", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `${run}; true`))).toEqual(["builtin-token", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - an && list is reported as shell-metachar", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `${run} && echo done`))).toEqual(["run-pinned", "shell-metachar"]);
  });

  it("masking witness - a trailing || colon is reported as shell-metachar", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `${run} || :`))).toEqual(["builtin-token", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - a command substitution is reported as shell-metachar", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `echo $(${run})`))).toEqual(["first-token", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - every shell control character is reported as shell-metachar", () => {
    const chars = ["|", ";", "&", "`", "$", "(", ")", "<", ">", "!", "'", '"', "\\", "{", "}", "*", "?", "[", "]", "~", "#"];
    expect(chars).toHaveLength(21);
    expect(new Set(chars).size).toBe(21);
    expect(SHELL_METACHARS).toHaveLength(21);
    expect(new Set(SHELL_METACHARS).size).toBe(21);
    expect([...SHELL_METACHARS].sort()).toEqual([...chars].sort());
    const results = chars.map((ch) =>
      ruleSetOf(withUnitRun(MAC_JOB, (run) => run.replace(" --bail=0", ` ${ch} --bail=0`))),
    );
    expect(results).toHaveLength(21);
    expect(results).toEqual(chars.map(() => ["run-pinned", "shell-metachar"]));
  });

  it("masking witness - a second line in the run block is reported as multi-line", () => {
    const workflow = withUnitRun("unit-tests", (run) => `${run.replace(/\n$/, "")}\necho done\n`);
    expect(ruleSetOf(workflow)).toEqual(["multi-line", "run-pinned"]);
  });

  it("masking witness - a carriage return in the run is reported as multi-line", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => run.replace(" --bail=0", "\r--bail=0")))).toEqual(["multi-line", "run-pinned"]);
  });

  it("masking witness - set +e before the command is reported as first-token and builtin-token", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `set +e ${run}`))).toEqual(["builtin-token", "first-token", "run-pinned"]);
  });

  it("masking witness - a first token other than node or npx is reported as first-token", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => `env ${run}`))).toEqual(["first-token", "run-pinned"]);
  });

  it("masking witness - each builtin token is reported as builtin-token", () => {
    const builtins = ["set", "exit", "trap", "true", ":", "eval", "exec", "source", ".", "command", "builtin", "shopt", "return"];
    expect(builtins).toHaveLength(13);
    expect(new Set(builtins).size).toBe(13);
    expect(MASKING_BUILTINS).toHaveLength(13);
    expect(new Set(MASKING_BUILTINS).size).toBe(13);
    expect([...MASKING_BUILTINS].sort()).toEqual([...builtins].sort());
    const results = builtins.map((token) => ruleSetOf(withUnitRun(MAC_JOB, (run) => `${run} ${token}`)));
    expect(results).toHaveLength(13);
    expect(results).toEqual(builtins.map(() => ["builtin-token", "run-pinned"]));
  });

  it("masking witness - a step-level shell key is reported as step-shell", () => {
    const workflow = cloneCi();
    unitStepIn(workflow, "unit-tests").shell = "bash";
    expect(ruleSetOf(workflow)).toEqual(["step-shell"]);
  });

  it("masking witness - a step-level if key is reported as step-if", () => {
    const workflow = cloneCi();
    unitStepIn(workflow, "unit-tests").if = false;
    expect(ruleSetOf(workflow)).toEqual(["step-if"]);
  });

  it("masking witness - a step-level continue-on-error key is reported as step-continue-on-error", () => {
    const workflow = cloneCi();
    unitStepIn(workflow, MAC_JOB)["continue-on-error"] = true;
    expect(ruleSetOf(workflow)).toEqual(["step-continue-on-error"]);
  });

  it("masking witness - job-level defaults.run.shell is reported as job-defaults", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].defaults = { run: { shell: "bash" } };
    expect(ruleSetOf(workflow)).toEqual(["job-defaults"]);
  });

  it("masking witness - workflow-level defaults.run.shell is reported as workflow-defaults", () => {
    const workflow = cloneCi();
    workflow.defaults = { run: { shell: "bash" } };
    expect(ruleSetOf(workflow)).toEqual(["workflow-defaults"]);
  });

  it("masking witness - continue-on-error on the macOS job is reported as job-continue-on-error", () => {
    const workflow = cloneCi();
    workflow.jobs[MAC_JOB]["continue-on-error"] = true;
    expect(ruleSetOf(workflow)).toEqual(["job-continue-on-error"]);
  });

  it("masking witness - both unit-config steps in one job is reported as owning-jobs", () => {
    const workflow = cloneCi();
    const macSteps = workflow.jobs[MAC_JOB].steps;
    const [moved] = macSteps.splice(macSteps.indexOf(unitStepIn(workflow, MAC_JOB)), 1);
    workflow.jobs["unit-tests"].steps.push(moved);
    expect(unitStepIn(workflow, MAC_JOB)).toBeUndefined();
    expect(ruleSetOf(workflow)).toEqual(["job-runs-on", "job-steps-before", "job-strategy", "job-timeout", "owning-jobs"]);
  });

  it("masking witness - a literal expression appended to a run is reported as run-expression", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => run + " ${{ '|| :' }}"))).toEqual(["builtin-token", "run-expression", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - a format expression appended to a run is reported as run-expression", () => {
    const workflow = withUnitRun("unit-tests", (run) => run.replace(/\n$/, "") + " ${{ format('{0}', '; true') }}\n");
    expect(ruleSetOf(workflow)).toEqual(["run-expression", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - a context-path expression outside the allowlist is reported as run-expression", () => {
    expect(ruleSetOf(withUnitRun(MAC_JOB, (run) => run + " ${{ github.run_id }}"))).toEqual(["run-expression", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - another spelling of the allowlisted expression is reported as run-expression", () => {
    const workflow = withUnitRun("unit-tests", (run) => run.split("${{ matrix.shard }}").join("${{matrix.shard}}"));
    expect(unitStepIn(workflow, "unit-tests").run).toContain("${{matrix.shard}}");
    expect(ruleSetOf(workflow)).toEqual(["run-expression", "run-pinned", "shell-metachar"]);
  });

  it("masking witness - a matrix value holding a masking string is reported as matrix-value", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].strategy.matrix.shard = ["1 || :", 2];
    expect(ruleSetOf(workflow)).toEqual(["job-strategy", "matrix-value", "shell-metachar"]);
  });

  it("masking witness - a matrix include entry holding a masking string is reported as matrix-value", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].strategy.matrix.include = [{ shard: "2; true" }];
    expect(ruleSetOf(workflow)).toEqual(["job-strategy", "matrix-value", "shell-metachar"]);
  });

  it("masking witness - a referenced matrix key with no literal values is reported as matrix-value", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].strategy.matrix = "${{ fromJSON(needs.sha-guard.outputs.matrix) }}";
    expect(ruleSetOf(workflow)).toEqual(["job-strategy", "matrix-value"]);
  });

  it("masking witness - if false on the unit-tests job is reported as job-if", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].if = false;
    expect(ruleSetOf(workflow)).toEqual(["job-if"]);
  });

  it("masking witness - a longer if on the macOS job is reported as job-if", () => {
    const workflow = cloneCi();
    workflow.jobs[MAC_JOB].if = "needs.sha-guard.outputs.skip != 'true' && false";
    expect(ruleSetOf(workflow)).toEqual(["job-if"]);
  });

  it("an owning job with no if, or exactly the sha-guard if, is not reported as job-if", () => {
    const workflow = cloneCi();
    delete workflow.jobs["unit-tests"].if;
    expect(workflow.jobs[MAC_JOB].if).toBe("needs.sha-guard.outputs.skip != 'true'");
    expect(ruleSetOf(workflow)).toEqual([]);
  });

  it("masking witness - every other line-break character is reported as multi-line", () => {
    const breaks = [0x0b, 0x0c, 0x85, 0x2028, 0x2029].map((code) => String.fromCharCode(code));
    const codes = [0x0a, 0x0d, 0x0b, 0x0c, 0x85, 0x2028, 0x2029];
    expect(codes).toHaveLength(7);
    expect(new Set(codes).size).toBe(7);
    expect(LINE_BREAK_CODES).toHaveLength(7);
    expect(new Set(LINE_BREAK_CODES).size).toBe(7);
    expect([...LINE_BREAK_CODES].sort((a, b) => a - b)).toEqual([...codes].sort((a, b) => a - b));
    expect(breaks.map((br) => br.codePointAt(0))).toEqual(codes.filter((code) => code !== 0x0a && code !== 0x0d));
    const results = breaks.map((br) => ruleSetOf(withUnitRun(MAC_JOB, (run) => run.replace(" --bail=0", `${br}--bail=0`))));
    expect(results).toHaveLength(5);
    expect(results).toEqual(breaks.map(() => ["multi-line", "run-pinned"]));
  });

  it("masking witness - a quote-wrapped or escaped builtin is reported as builtin-token and shell-metachar", () => {
    const runs = [`npx -c 'exit 0' --config ${UNIT_CONFIG}`, `npx "true" --config ${UNIT_CONFIG}`, `npx \\exit --config ${UNIT_CONFIG}`];
    const results = runs.map((text) => ruleSetOf(withUnitRun(MAC_JOB, () => text)));
    expect(results).toHaveLength(3);
    expect(results).toEqual(runs.map(() => ["builtin-token", "run-pinned", "shell-metachar"]));
  });

  it("masking witness - a matrix value expanded in leading position is reported as first-token and builtin-token", () => {
    const workflow = withUnitRun(
      "unit-tests",
      () => "${{ matrix.shard }} node scripts/vitest-runner.mjs --timeout 3600000 --config vitest.config.unit.mjs --bail=0\n",
    );
    workflow.jobs["unit-tests"].strategy.matrix.shard = ["true"];
    expect(expandRun(unitStepIn(workflow, "unit-tests").run, workflow.jobs["unit-tests"])[0].startsWith("true node ")).toBe(true);
    expect(ruleSetOf(workflow)).toEqual(["builtin-token", "first-token", "matrix-value", "run-pinned"]);
  });

  it("masking witness - a matrix value that is not a positive integer is reported as matrix-value", () => {
    const values = ["true", "exit", "set", "trap", "--passWithNoTests", "-t", "--changed", 0, -1, 1.5];
    const results = values.map((value) => {
      const workflow = cloneCi();
      workflow.jobs["unit-tests"].strategy.matrix.shard = [1, value];
      return ruleSetOf(workflow);
    });
    expect(results).toHaveLength(10);
    expect(results).toEqual(values.map(() => ["job-strategy", "matrix-value"]));
  });

  it("masking witness - a shrunk shard list or a fail-fast change is reported as job-strategy", () => {
    const shrunk = cloneCi();
    shrunk.jobs["unit-tests"].strategy.matrix.shard = [1];
    const failFast = cloneCi();
    failFast.jobs["unit-tests"].strategy["fail-fast"] = true;
    expect(ruleSetOf(shrunk)).toEqual(["job-strategy"]);
    expect(ruleSetOf(failFast)).toEqual(["job-strategy"]);
  });

  it("masking witness - a command that cannot fail on a real regression is reported as run-pinned", () => {
    const runs = [
      `${PINNED_MAC_RUN} --passWithNoTests`,
      `${PINNED_MAC_RUN} --allowOnly`,
      `${PINNED_MAC_RUN} -t nomatch`,
      `${PINNED_MAC_RUN} --dir /nonexistent`,
      `${PINNED_MAC_RUN} --changed`,
      `node -e 0 ${UNIT_CONFIG}`,
      `node --version ${UNIT_CONFIG}`,
    ];
    const results = runs.map((text) => ruleSetOf(withUnitRun(MAC_JOB, () => text)));
    expect(results).toHaveLength(7);
    expect(results).toEqual(runs.map(() => ["run-pinned"]));
  });

  it("masking witness - an owning job needs other than sha-guard is reported as job-needs", () => {
    const extra = cloneCi();
    extra.jobs["unit-tests"].needs = ["sha-guard", "provenance"];
    const none = cloneCi();
    delete none.jobs[MAC_JOB].needs;
    expect(ruleSetOf(extra)).toEqual(["job-needs"]);
    expect(ruleSetOf(none)).toEqual(["job-needs"]);
  });

  it("masking witness - a changed runs-on or timeout-minutes is reported as job-runs-on or job-timeout", () => {
    const runner = cloneCi();
    runner.jobs["unit-tests"]["runs-on"] = "self-hosted";
    const timeout = cloneCi();
    timeout.jobs[MAC_JOB]["timeout-minutes"] = 1;
    expect(ruleSetOf(runner)).toEqual(["job-runs-on"]);
    expect(ruleSetOf(timeout)).toEqual(["job-timeout"]);
  });

  it("masking witness - an owning-job key outside the allowlist is reported as job-key", () => {
    const additions = [
      ["container", { image: "node:22" }],
      ["services", { db: { image: "postgres" } }],
      ["env", { BASH_ENV: "./x.sh" }],
    ];
    const results = additions.map(([key, value]) => {
      const workflow = cloneCi();
      workflow.jobs["unit-tests"][key] = value;
      return ruleSetOf(workflow);
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual([["job-key"], ["job-key"], ["env-key", "job-key"]]);
  });

  it("masking witness - a workflow-root key outside the allowlist is reported as workflow-key", () => {
    const additions = [
      ["env", { BASH_ENV: "./x.sh" }],
      ["concurrency", { group: "ci", "cancel-in-progress": true }],
    ];
    const results = additions.map(([key, value]) => {
      const workflow = cloneCi();
      workflow[key] = value;
      return ruleSetOf(workflow);
    });
    expect(results).toHaveLength(2);
    expect(results).toEqual([["env-key", "workflow-key"], ["workflow-key"]]);
  });

  it("masking witness - a unit-config step key outside the allowlist is reported as step-key", () => {
    const additions = [
      ["working-directory", "packages/mcp-rks"],
      ["id", "unit"],
      ["timeout-minutes", 1],
    ];
    const results = additions.map(([key, value]) => {
      const workflow = cloneCi();
      unitStepIn(workflow, MAC_JOB)[key] = value;
      return ruleSetOf(workflow);
    });
    expect(results).toHaveLength(3);
    expect(results).toEqual(additions.map(() => ["step-key"]));
  });

  it("masking witness - a changed or added step before the unit step is reported as job-steps-before", () => {
    const envWrite = cloneCi();
    const macSteps = envWrite.jobs[MAC_JOB].steps;
    macSteps.splice(macSteps.indexOf(unitStepIn(envWrite, MAC_JOB)), 0, { run: 'echo "BASH_ENV=./x.sh" >> "$GITHUB_ENV"' });
    const action = cloneCi();
    const linuxSteps = action.jobs["unit-tests"].steps;
    linuxSteps.splice(linuxSteps.indexOf(unitStepIn(action, "unit-tests")), 0, { uses: "./.github/actions/rewrite-unit-config" });
    const hooks = cloneCi();
    hooks.jobs["unit-tests"].steps.find((s) => s.name === "Verify guardrails hooks exist").run +=
      'echo "PATH=/tmp/fake:$PATH" >> "$GITHUB_ENV"\n';
    const checkout = cloneCi();
    checkout.jobs[MAC_JOB].steps[0].uses = "actions/checkout@v5";
    const results = [envWrite, action, hooks, checkout].map((workflow) => ruleSetOf(workflow));
    expect(results).toEqual([["job-steps-before"], ["job-steps-before"], ["job-steps-before"], ["job-steps-before"]]);
  });

  it("masking witness - a unit-tier step hidden from discovery is reported as owning-jobs", () => {
    const obfuscated = withUnitRun(MAC_JOB, () => 'npx vitest run --config vitest.config.unit.m""js --bail=0 claude-cli plan-worker');
    const script = withUnitRun(MAC_JOB, () => "npm run test:unit");
    expect(ruleSetOf(obfuscated)).toEqual(["owning-jobs"]);
    expect(ruleSetOf(script)).toEqual(["owning-jobs"]);
  });

  it("masking witness - a decoy beside a hidden unit-tier step is reported as run-pinned or job-steps-before", () => {
    const hide = () => withUnitRun(MAC_JOB, () => 'npx vitest run --config vitest.config.unit.m""js --bail=0 claude-cli plan-worker');
    const looseDecoy = hide();
    looseDecoy.jobs[MAC_JOB].steps.push({ name: "decoy", run: `npx vitest run --config ${UNIT_CONFIG} --bail=0 decoy` });
    const exactDecoy = hide();
    exactDecoy.jobs[MAC_JOB].steps.push({ name: "decoy", run: PINNED_MAC_RUN });
    expect(ruleSetOf(looseDecoy)).toEqual(["run-pinned"]);
    expect(ruleSetOf(exactDecoy)).toEqual(["env-value", "job-steps-before"]);
  });

  it("masking witness - one pinned command run by both unit-config steps is reported as run-pinned", () => {
    const workflow = withUnitRun("unit-tests", () => PINNED_MAC_RUN);
    expect(ruleSetOf(workflow)).toEqual(["env-key", "job-runs-on", "job-steps-before", "job-strategy", "job-timeout", "run-pinned"]);
  });

  it("benign run variants trip only the pin, so no syntax rule is over-broad", () => {
    const mac = withUnitRun(MAC_JOB, () => `npx vitest run --config ${UNIT_CONFIG} --bail=0 --shard=1/2 claude-cli plan-worker`);
    const linux = withUnitRun("unit-tests", (run) => run.split("${{ matrix.shard }}").join("1"));
    expect(ruleSetOf(mac)).toEqual(["run-pinned"]);
    expect(ruleSetOf(linux)).toEqual(["run-pinned"]);
  });

  // backlog.fix.ci-unit-tier-masking-guard-env-keys witnesses. env-key and env-value violations are read
  // back from the shared check as { where, detail }; every sweep asserts its length plus a mapped toEqual.
  const ENV_ROUTE_NAMES = ["BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "BASH_FUNC_node%%", "PATH", "NODE_OPTIONS"];
  const NON_MAPPING_ENVS = ["${{ fromJSON(needs.sha-guard.outputs.env) }}", ["BASH_ENV=./x.sh"], null];
  const UNIT_OWNING_JOB_IDS = ["unit-tests", MAC_JOB];
  // Every env name ci.yml sets on a unit-config step today, with the job that owns that step.
  const PINNED_ENV_CASES = [
    ["unit-tests", "ROUTEKIT_VITEST_JSON_OUTPUT"],
    ["unit-tests", "ROUTEKIT_RAG_EMBEDDINGS_MODE"],
    [MAC_JOB, "ROUTEKIT_RAG_EMBEDDINGS_MODE"],
  ];
  const CHANGED_ENV_VALUES = ["/dev/null", "", "model", 1, true, null];
  const envKeysOf = (workflow) =>
    checkUnitTierMasking(workflow)
      .violations.filter((v) => v.rule === "env-key")
      .map(({ where, detail }) => ({ where, detail }));
  const envValuesOf = (workflow) =>
    checkUnitTierMasking(workflow)
      .violations.filter((v) => v.rule === "env-value")
      .map(({ where, detail }) => ({ where, detail }));

  it("masking witness - an unlisted env name on a unit-config step is reported as env-key", () => {
    const cases = UNIT_OWNING_JOB_IDS.flatMap((jobId) => ENV_ROUTE_NAMES.map((name) => [jobId, name]));
    const results = cases.map(([jobId, name]) => {
      const workflow = cloneCi();
      const step = unitStepIn(workflow, jobId);
      step.env = { ...step.env, [name]: "./x.sh" };
      return [ruleSetOf(workflow), envKeysOf(workflow).map((v) => v.detail)];
    });
    expect(results).toHaveLength(14);
    expect(results).toEqual(cases.map(([, name]) => [["env-key"], [name]]));
  });

  it("masking witness - an unlisted env name on an owning job is reported as env-key and job-key", () => {
    const cases = UNIT_OWNING_JOB_IDS.flatMap((jobId) => ENV_ROUTE_NAMES.map((name) => [jobId, name]));
    const results = cases.map(([jobId, name]) => {
      const workflow = cloneCi();
      workflow.jobs[jobId].env = { [name]: "./x.sh" };
      return [ruleSetOf(workflow), envKeysOf(workflow)];
    });
    expect(results).toHaveLength(14);
    expect(results).toEqual(cases.map(([jobId, name]) => [["env-key", "job-key"], [{ where: jobId, detail: name }]]));
  });

  it("masking witness - an unlisted env name on the workflow root is reported as env-key and workflow-key", () => {
    const results = ENV_ROUTE_NAMES.map((name) => {
      const workflow = cloneCi();
      workflow.env = { [name]: "./x.sh" };
      return [ruleSetOf(workflow), envKeysOf(workflow)];
    });
    expect(results).toHaveLength(7);
    expect(results).toEqual(ENV_ROUTE_NAMES.map((name) => [["env-key", "workflow-key"], [{ where: "workflow", detail: name }]]));
  });

  it("masking witness - a unit-config step env that is not a mapping is reported as env-shape", () => {
    const cases = UNIT_OWNING_JOB_IDS.flatMap((jobId) => NON_MAPPING_ENVS.map((env) => [jobId, env]));
    const results = cases.map(([jobId, env]) => {
      const workflow = cloneCi();
      unitStepIn(workflow, jobId).env = env;
      return ruleSetOf(workflow);
    });
    expect(results).toHaveLength(6);
    expect(results).toEqual(cases.map(() => ["env-shape"]));
  });

  it("masking witness - an owning-job or workflow-root env that is not a mapping is reported as env-shape", () => {
    const jobCases = UNIT_OWNING_JOB_IDS.flatMap((jobId) => NON_MAPPING_ENVS.map((env) => [jobId, env]));
    const jobResults = jobCases.map(([jobId, env]) => {
      const workflow = cloneCi();
      workflow.jobs[jobId].env = env;
      return ruleSetOf(workflow);
    });
    const rootResults = NON_MAPPING_ENVS.map((env) => {
      const workflow = cloneCi();
      workflow.env = env;
      return ruleSetOf(workflow);
    });
    expect(jobResults).toHaveLength(6);
    expect(jobResults).toEqual(jobCases.map(() => ["env-shape", "job-key"]));
    expect(rootResults).toHaveLength(3);
    expect(rootResults).toEqual(NON_MAPPING_ENVS.map(() => ["env-shape", "workflow-key"]));
  });

  it("masking witness - an allowlisted env name in another case is reported as env-key", () => {
    const names = ["routekit_vitest_json_output", "Routekit_Rag_Embeddings_Mode"];
    const cases = UNIT_OWNING_JOB_IDS.flatMap((jobId) => names.map((name) => [jobId, name]));
    const results = cases.map(([jobId, name]) => {
      const workflow = cloneCi();
      const step = unitStepIn(workflow, jobId);
      step.env = { ...step.env, [name]: "stub" };
      return [ruleSetOf(workflow), envKeysOf(workflow).map((v) => v.detail)];
    });
    expect(results).toHaveLength(4);
    expect(results).toEqual(cases.map(([, name]) => [["env-key"], [name]]));
  });

  it("masking witness - a pinned step env name on an owning job or the workflow root is reported as env-key and job-key or workflow-key", () => {
    const jobResults = UNIT_OWNING_JOB_IDS.map((jobId) => {
      const workflow = cloneCi();
      workflow.jobs[jobId].env = { ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub" };
      return [ruleSetOf(workflow), envKeysOf(workflow)];
    });
    const root = cloneCi();
    root.env = { ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub" };
    expect(jobResults).toHaveLength(2);
    expect(jobResults).toEqual(
      UNIT_OWNING_JOB_IDS.map((jobId) => [["env-key", "job-key"], [{ where: jobId, detail: "ROUTEKIT_RAG_EMBEDDINGS_MODE" }]]),
    );
    expect([ruleSetOf(root), envKeysOf(root)]).toEqual([
      ["env-key", "workflow-key"],
      [{ where: "workflow", detail: "ROUTEKIT_RAG_EMBEDDINGS_MODE" }],
    ]);
  });

  it("pinned env names with their pinned values on each unit-config step are not reported", () => {
    const workflow = cloneCi();
    expect(Object.keys(unitStepIn(workflow, "unit-tests").env)).toEqual(["ROUTEKIT_VITEST_JSON_OUTPUT", "ROUTEKIT_RAG_EMBEDDINGS_MODE"]);
    expect(Object.keys(unitStepIn(workflow, MAC_JOB).env)).toEqual(["ROUTEKIT_RAG_EMBEDDINGS_MODE"]);
    unitStepIn(workflow, "unit-tests").env = {
      ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub",
      ROUTEKIT_VITEST_JSON_OUTPUT: ".rks/test-reports/vitest-unit-${{ github.run_id }}-shard${{ matrix.shard }}.json",
    };
    unitStepIn(workflow, MAC_JOB).env = { ROUTEKIT_RAG_EMBEDDINGS_MODE: "stub" };
    expect(ruleSetOf(workflow)).toEqual([]);
  });

  it("masking witness - a pinned env name with a changed or non-string value on a unit-config step is reported as env-value", () => {
    const cases = PINNED_ENV_CASES.flatMap(([jobId, name]) => CHANGED_ENV_VALUES.map((value) => [jobId, name, value]));
    const results = cases.map(([jobId, name, value]) => {
      const workflow = cloneCi();
      unitStepIn(workflow, jobId).env[name] = value;
      return [ruleSetOf(workflow), envValuesOf(workflow).map((v) => v.detail)];
    });
    expect(results).toHaveLength(18);
    expect(results).toEqual(cases.map(([, name]) => [["env-value"], [name]]));
  });

  it("masking witness - a pinned env name or the whole env removed from a unit-config step is reported as env-value", () => {
    const removed = PINNED_ENV_CASES.map(([jobId, name]) => {
      const workflow = cloneCi();
      delete unitStepIn(workflow, jobId).env[name];
      return [ruleSetOf(workflow), envValuesOf(workflow).map((v) => v.detail)];
    });
    const noEnv = UNIT_OWNING_JOB_IDS.map((jobId) => {
      const workflow = cloneCi();
      delete unitStepIn(workflow, jobId).env;
      return [ruleSetOf(workflow), envValuesOf(workflow).map((v) => v.detail).sort()];
    });
    expect(removed).toHaveLength(3);
    expect(removed).toEqual(PINNED_ENV_CASES.map(([, name]) => [["env-value"], [name]]));
    expect(noEnv).toHaveLength(2);
    expect(noEnv).toEqual([
      [["env-value"], ["ROUTEKIT_RAG_EMBEDDINGS_MODE", "ROUTEKIT_VITEST_JSON_OUTPUT"]],
      [["env-value"], ["ROUTEKIT_RAG_EMBEDDINGS_MODE"]],
    ]);
  });

  it("masking witness - a pinned env name moved to a unit-config step where ci.yml does not set it is reported as env-key", () => {
    const workflow = cloneCi();
    const step = unitStepIn(workflow, MAC_JOB);
    expect(Object.keys(step.env)).toEqual(["ROUTEKIT_RAG_EMBEDDINGS_MODE"]);
    step.env.ROUTEKIT_VITEST_JSON_OUTPUT = ".rks/test-reports/vitest-unit-${{ github.run_id }}-shard${{ matrix.shard }}.json";
    expect(ruleSetOf(workflow)).toEqual(["env-key"]);
    expect(envKeysOf(workflow)).toEqual([{ where: `${MAC_JOB}: ${step.name}`, detail: "ROUTEKIT_VITEST_JSON_OUTPUT" }]);
  });

  // backlog.fix.ci-unit-tier-masking-guard-pin-failure-messages witnesses: every failure against a pin names the
  // pin and the ci.yml location to update. Each assertion is an exact toEqual on whole violation objects, so an
  // unexpected or missing `update` field fails it. On the current ci.yml the unit step sits at steps[5] in
  // unit-tests and steps[3] in the macOS job (the steps before it equal the pin), asserted where relied on.
  const violationsOf = (workflow, rule) => checkUnitTierMasking(workflow).violations.filter((v) => v.rule === rule);
  const unitWhereOf = (workflow, jobId) => {
    const step = unitStepIn(workflow, jobId);
    return `${jobId}: ${step.name ?? step.run}`;
  };

  it("every unit-tier pin carries a distinct identifier that never decides a match", () => {
    const ids = UNIT_TIER_PINS.map((p) => p.id);
    expect(ids).toEqual(["linux-unit-tier", "macos-unit-tier"]);
    expect(new Set(ids).size).toBe(UNIT_TIER_PINS.length);
    const renamed = cloneCi();
    renamed.jobs = Object.fromEntries(
      Object.entries(renamed.jobs).map(([jobId, job]) => [UNIT_OWNING_JOB_IDS.includes(jobId) ? `renamed-${jobId}` : jobId, job]),
    );
    try {
      UNIT_TIER_PINS[0].id = "macos-unit-tier";
      UNIT_TIER_PINS[1].id = "";
      expect(checkUnitTierMasking(ci).violations).toEqual([]);
      const { pairs, violations } = checkUnitTierMasking(renamed);
      expect(pairs).toHaveLength(2);
      expect(pairs.map((p) => p.jobId).sort()).toEqual([`renamed-${MAC_JOB}`, "renamed-unit-tests"].sort());
      expect(violations).toEqual([]);
    } finally {
      UNIT_TIER_PINS[0].id = ids[0];
      UNIT_TIER_PINS[1].id = ids[1];
    }
    expect(UNIT_TIER_PINS.map((p) => p.id)).toEqual(ids);
  });

  it("a job-runs-on failure names the pin, jobs.<jobId>.runs-on, the pinned value and the actual value", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"]["runs-on"] = "self-hosted";
    expect(violationsOf(workflow, "job-runs-on")).toEqual([
      {
        rule: "job-runs-on",
        where: "unit-tests",
        detail: 'pin linux-unit-tier (UNIT_TIER_PINS[0]): ci.yml jobs.unit-tests.runs-on is "self-hosted", pinned "ubuntu-latest"',
      },
    ]);
  });

  it("a job-timeout failure names the pin, jobs.<jobId>.timeout-minutes, the pinned value and the actual value", () => {
    const workflow = cloneCi();
    workflow.jobs[MAC_JOB]["timeout-minutes"] = 1;
    expect(violationsOf(workflow, "job-timeout")).toEqual([
      {
        rule: "job-timeout",
        where: MAC_JOB,
        detail: `pin macos-unit-tier (UNIT_TIER_PINS[1]): ci.yml jobs.${MAC_JOB}.timeout-minutes is 1, pinned 30`,
      },
    ]);
  });

  it("a job-strategy failure names the pin and jobs.<jobId>.strategy", () => {
    const workflow = cloneCi();
    workflow.jobs["unit-tests"].strategy["fail-fast"] = true;
    expect(violationsOf(workflow, "job-strategy")).toEqual([
      {
        rule: "job-strategy",
        where: "unit-tests",
        detail: "pin linux-unit-tier (UNIT_TIER_PINS[0]): ci.yml jobs.unit-tests.strategy differs from UNIT_TIER_PINS[0].strategy",
      },
    ]);
  });

  it("a job-steps-before failure names the pin, the first differing step index, its ci.yml location and the pin entry to update", () => {
    const checkout = cloneCi();
    checkout.jobs[MAC_JOB].steps[0].uses = "actions/checkout@v5";
    const hooks = cloneCi();
    expect(hooks.jobs["unit-tests"].steps[1].name).toBe("Verify guardrails hooks exist");
    hooks.jobs["unit-tests"].steps[1].run += 'echo "PATH=/tmp/fake:$PATH" >> "$GITHUB_ENV"\n';
    const setupNode = cloneCi();
    expect(setupNode.jobs[MAC_JOB].steps[1].name).toBe("Setup Node.js");
    setupNode.jobs[MAC_JOB].steps[1].with["node-version"] = "20";
    const npmCi = cloneCi();
    expect(npmCi.jobs["unit-tests"].steps[3].name).toBe("Install dependencies");
    npmCi.jobs["unit-tests"].steps[3].run = "npm install";
    const results = [checkout, hooks, setupNode, npmCi].map((workflow) => violationsOf(workflow, "job-steps-before"));
    expect(results).toHaveLength(4);
    expect(results).toEqual([
      [
        {
          rule: "job-steps-before",
          where: MAC_JOB,
          detail: `pin macos-unit-tier (UNIT_TIER_PINS[1]): ci.yml jobs.${MAC_JOB}.steps[0] differs from UNIT_TIER_PINS[1].stepsBefore[0]; 3 steps before the unit step, pinned 3`,
        },
      ],
      [
        {
          rule: "job-steps-before",
          where: "unit-tests",
          detail:
            "pin linux-unit-tier (UNIT_TIER_PINS[0]): ci.yml jobs.unit-tests.steps[1] differs from UNIT_TIER_PINS[0].stepsBefore[1] (run: PINNED_HOOKS_CHECK_RUN); 5 steps before the unit step, pinned 5",
        },
      ],
      [
        {
          rule: "job-steps-before",
          where: MAC_JOB,
          detail: `pin macos-unit-tier (UNIT_TIER_PINS[1]): ci.yml jobs.${MAC_JOB}.steps[1] differs from UNIT_TIER_PINS[1].stepsBefore[1] (PINNED_SETUP_NODE); 3 steps before the unit step, pinned 3`,
        },
      ],
      [
        {
          rule: "job-steps-before",
          where: "unit-tests",
          detail:
            "pin linux-unit-tier (UNIT_TIER_PINS[0]): ci.yml jobs.unit-tests.steps[3] differs from UNIT_TIER_PINS[0].stepsBefore[3] (PINNED_NPM_CI); 5 steps before the unit step, pinned 5",
        },
      ],
    ]);
  });

  it("a job-steps-before failure from an added step names the pin and the step-count mismatch", () => {
    const workflow = cloneCi();
    const macSteps = workflow.jobs[MAC_JOB].steps;
    macSteps.splice(macSteps.indexOf(unitStepIn(workflow, MAC_JOB)), 0, { run: 'echo "BASH_ENV=./x.sh" >> "$GITHUB_ENV"' });
    expect(violationsOf(workflow, "job-steps-before")).toEqual([
      {
        rule: "job-steps-before",
        where: MAC_JOB,
        detail: `pin macos-unit-tier (UNIT_TIER_PINS[1]): ci.yml jobs.${MAC_JOB}.steps[3] differs from UNIT_TIER_PINS[1].stepsBefore (no pinned step at index 3); 4 steps before the unit step, pinned 3`,
      },
    ]);
  });

  it("a job-steps-before failure from a removed step names the pinned entry the actual steps no longer reach", () => {
    const workflow = cloneCi();
    const linuxSteps = workflow.jobs["unit-tests"].steps;
    expect(linuxSteps.indexOf(unitStepIn(workflow, "unit-tests"))).toBe(5);
    expect(linuxSteps[3].name).toBe("Install dependencies");
    linuxSteps.splice(3, 1);
    expect(ruleSetOf(workflow)).toEqual(["job-steps-before"]);
    expect(violationsOf(workflow, "job-steps-before")).toEqual([
      {
        rule: "job-steps-before",
        where: "unit-tests",
        detail:
          "pin linux-unit-tier (UNIT_TIER_PINS[0]): ci.yml jobs.unit-tests.steps[3] differs from UNIT_TIER_PINS[0].stepsBefore[3] (PINNED_NPM_CI); 4 steps before the unit step, pinned 5",
      },
    ]);
  });

  it("a job-steps-before failure whose steps equal the pin at every index names the last index (fallback)", () => {
    // An explicit undefined entry past the end of the pin compares equal to the absent pin entry at that index,
    // while the whole arrays still differ, so no first differing index is found and the count - 1 fallback names
    // it. No YAML parse yields undefined, so the witness builds the array directly. unitStepIn is not called
    // after the insert, because it reads .run on every step.
    const workflow = cloneCi();
    const macSteps = workflow.jobs[MAC_JOB].steps;
    const at = macSteps.indexOf(unitStepIn(workflow, MAC_JOB));
    expect(at).toBe(3);
    macSteps.splice(at, 0, undefined);
    expect(ruleSetOf(workflow)).toEqual(["job-steps-before"]);
    expect(violationsOf(workflow, "job-steps-before")).toEqual([
      {
        rule: "job-steps-before",
        where: MAC_JOB,
        detail: `pin macos-unit-tier (UNIT_TIER_PINS[1]): ci.yml jobs.${MAC_JOB}.steps[3] differs from UNIT_TIER_PINS[1].stepsBefore (no pinned step at index 3); 4 steps before the unit step, pinned 3`,
      },
    ]);
  });

  it("env-value failures from a removed pinned env name or a removed step env name the pin and the ci.yml location", () => {
    const name = cloneCi();
    delete unitStepIn(name, MAC_JOB).env.ROUTEKIT_RAG_EMBEDDINGS_MODE;
    const whole = cloneCi();
    delete unitStepIn(whole, "unit-tests").env;
    expect([ruleSetOf(name), ruleSetOf(whole)]).toEqual([["env-value"], ["env-value"]]);
    expect(violationsOf(name, "env-value")).toEqual([
      {
        rule: "env-value",
        where: unitWhereOf(name, MAC_JOB),
        detail: "ROUTEKIT_RAG_EMBEDDINGS_MODE",
        update: `pin macos-unit-tier (UNIT_TIER_PINS[1]): update ci.yml jobs.${MAC_JOB}.steps[3].env.ROUTEKIT_RAG_EMBEDDINGS_MODE; pin entry UNIT_TIER_PINS[1].env.ROUTEKIT_RAG_EMBEDDINGS_MODE`,
      },
    ]);
    expect(violationsOf(whole, "env-value")).toEqual([
      {
        rule: "env-value",
        where: unitWhereOf(whole, "unit-tests"),
        detail: "ROUTEKIT_VITEST_JSON_OUTPUT",
        update:
          "pin linux-unit-tier (UNIT_TIER_PINS[0]): update ci.yml jobs.unit-tests.steps[5].env.ROUTEKIT_VITEST_JSON_OUTPUT; pin entry UNIT_TIER_PINS[0].env.ROUTEKIT_VITEST_JSON_OUTPUT",
      },
      {
        rule: "env-value",
        where: unitWhereOf(whole, "unit-tests"),
        detail: "ROUTEKIT_RAG_EMBEDDINGS_MODE",
        update:
          "pin linux-unit-tier (UNIT_TIER_PINS[0]): update ci.yml jobs.unit-tests.steps[5].env.ROUTEKIT_RAG_EMBEDDINGS_MODE; pin entry UNIT_TIER_PINS[0].env.ROUTEKIT_RAG_EMBEDDINGS_MODE",
      },
    ]);
  });

  it("a run-pinned failure for an unmatched run names jobs.<jobId>.steps[i].run and every pin identifier", () => {
    expect(ci.jobs[MAC_JOB].steps.indexOf(unitStepIn(ci, MAC_JOB))).toBe(3);
    const workflow = withUnitRun(MAC_JOB, (run) => `${run} --changed`);
    expect(violationsOf(workflow, "run-pinned")).toEqual([
      {
        rule: "run-pinned",
        where: unitWhereOf(workflow, MAC_JOB),
        detail: `run is not one of the pinned unit-tier commands; update ci.yml jobs.${MAC_JOB}.steps[3].run (compared with pins linux-unit-tier, macos-unit-tier)`,
      },
    ]);
  });

  it("a run-pinned failure for an already-claimed pin names the pin and jobs.<jobId>.steps[i].run", () => {
    const workflow = withUnitRun("unit-tests", () => PINNED_MAC_RUN);
    const owners = Object.keys(workflow.jobs).filter((jobId) => UNIT_OWNING_JOB_IDS.includes(jobId));
    expect(owners).toHaveLength(2);
    const second = owners[1];
    const index = { "unit-tests": 5, [MAC_JOB]: 3 }[second];
    expect(workflow.jobs[second].steps.indexOf(unitStepIn(workflow, second))).toBe(index);
    expect(violationsOf(workflow, "run-pinned")).toEqual([
      {
        rule: "run-pinned",
        where: unitWhereOf(workflow, second),
        detail: `pinned command already run by another unit-config step; pin macos-unit-tier (UNIT_TIER_PINS[1]): update ci.yml jobs.${second}.steps[${index}].run`,
      },
    ]);
  });

  it("env-shape, env-key and env-value failures on a pinned step name the pin and the ci.yml location with where and detail unchanged", () => {
    expect(ci.jobs["unit-tests"].steps.indexOf(unitStepIn(ci, "unit-tests"))).toBe(5);
    expect(ci.jobs[MAC_JOB].steps.indexOf(unitStepIn(ci, MAC_JOB))).toBe(3);
    const shape = cloneCi();
    unitStepIn(shape, MAC_JOB).env = null;
    const key = cloneCi();
    unitStepIn(key, MAC_JOB).env.BASH_ENV = "./x.sh";
    const value = cloneCi();
    unitStepIn(value, "unit-tests").env.ROUTEKIT_RAG_EMBEDDINGS_MODE = "model";
    expect(violationsOf(shape, "env-shape")).toEqual([
      {
        rule: "env-shape",
        where: unitWhereOf(shape, MAC_JOB),
        detail: "env is not a mapping",
        update: `pin macos-unit-tier (UNIT_TIER_PINS[1]): update ci.yml jobs.${MAC_JOB}.steps[3].env; pin entry UNIT_TIER_PINS[1].env`,
      },
    ]);
    expect(violationsOf(key, "env-key")).toEqual([
      {
        rule: "env-key",
        where: unitWhereOf(key, MAC_JOB),
        detail: "BASH_ENV",
        update: `pin macos-unit-tier (UNIT_TIER_PINS[1]): update ci.yml jobs.${MAC_JOB}.steps[3].env.BASH_ENV; pin entry UNIT_TIER_PINS[1].env`,
      },
    ]);
    expect(violationsOf(value, "env-value")).toEqual([
      {
        rule: "env-value",
        where: unitWhereOf(value, "unit-tests"),
        detail: "ROUTEKIT_RAG_EMBEDDINGS_MODE",
        update:
          "pin linux-unit-tier (UNIT_TIER_PINS[0]): update ci.yml jobs.unit-tests.steps[5].env.ROUTEKIT_RAG_EMBEDDINGS_MODE; pin entry UNIT_TIER_PINS[0].env.ROUTEKIT_RAG_EMBEDDINGS_MODE",
      },
    ]);
    const root = cloneCi();
    root.env = { BASH_ENV: "./x.sh" };
    const job = cloneCi();
    job.jobs[MAC_JOB].env = null;
    expect(violationsOf(root, "env-key")).toEqual([{ rule: "env-key", where: "workflow", detail: "BASH_ENV" }]);
    expect(violationsOf(job, "env-shape")).toEqual([{ rule: "env-shape", where: MAC_JOB, detail: "env is not a mapping" }]);
    expect([...violationsOf(root, "env-key"), ...violationsOf(job, "env-shape")].map((v) => Object.keys(v))).toEqual([
      ["rule", "where", "detail"],
      ["rule", "where", "detail"],
    ]);
  });

  it("an unlisted env name on a job that owns no unit-config step is not reported", () => {
    const workflow = cloneCi();
    expect(workflow.jobs["sha-guard"].steps[0].env.GH_TOKEN).toBe("${{ github.token }}");
    workflow.jobs["sha-guard"].env = { BASH_ENV: "./x.sh", NODE_OPTIONS: "--require ./x.cjs" };
    workflow.jobs["integration-tests"].env = { BASH_ENV: "./x.sh", NODE_OPTIONS: "--require ./x.cjs" };
    expect(ruleSetOf(workflow)).toEqual([]);
  });

  it("edits that cannot hide a failure are not reported", () => {
    const renamed = cloneCi();
    unitStepIn(renamed, MAC_JOB).name = "macOS unit lane";
    unitStepIn(renamed, "unit-tests").name = "Unit tests";
    const titled = cloneCi();
    titled.jobs[MAC_JOB].name = "macOS process lane";
    const appended = cloneCi();
    appended.jobs[MAC_JOB].steps.push({ name: "After", run: "echo done" });
    expect([renamed, titled, appended].map((workflow) => ruleSetOf(workflow))).toEqual([[], [], []]);
  });
});

describe("ci.yml — integration-tests job", () => {
  it("has an integration-tests job", () => {
    expect(ci.jobs["integration-tests"]).toBeDefined();
  });

  it("integration-tests job runs npm run test:mock", () => {
    const steps = ci.jobs["integration-tests"].steps;
    const testStep = steps.find(s => s.run && s.run.includes("test:mock"));
    expect(testStep).toBeDefined();
    expect(testStep.run).toContain("npm run test:mock");
  });

  it("integration-tests declares needs: unit-tests", () => {
    const needs = ci.jobs["integration-tests"].needs;
    const needsArr = Array.isArray(needs) ? needs : [needs];
    expect(needsArr).toContain("unit-tests");
  });

  it("integration-tests is scoped to staging branch events via if condition", () => {
    const ifCond = ci.jobs["integration-tests"].if ?? "";
    expect(String(ifCond)).toMatch(/staging/);
  });
});

describe("ci.yml — triggers", () => {
  it("has workflow_dispatch trigger", () => {
    expect(ci.on.workflow_dispatch).toBeDefined();
  });

  it("has schedule cron trigger", () => {
    expect(ci.on.schedule).toBeDefined();
    const crons = ci.on.schedule.map(s => s.cron);
    expect(crons.length).toBeGreaterThan(0);
    expect(crons[0]).toMatch(/^\d+ \d+ /);
  });
});

describe("ci.yml — e2e-tests job", () => {
  it("has an e2e-tests job", () => {
    expect(ci.jobs["e2e-tests"]).toBeDefined();
  });

  it("e2e-tests job is conditional on secrets.RKS_E2E_ENABLED", () => {
    const ifCond = String(ci.jobs["e2e-tests"].if ?? "");
    expect(ifCond).toContain("RKS_E2E_ENABLED");
  });
});

describe("how-to.test-tiers.e2e-invocation.md", () => {
  const howTo = readFileSync(
    join(ROOT, "notes/how-to.test-tiers.e2e-invocation.md"),
    "utf8"
  );

  it("documents manual invocation via gh workflow run", () => {
    expect(howTo).toContain("gh workflow run");
  });

  it("documents required secrets and environment variables", () => {
    expect(howTo).toContain("RKS_E2E_ENABLED");
    expect(howTo).toContain("ANTHROPIC_API_KEY");
  });

  it("documents local npm run test:e2e command", () => {
    expect(howTo).toContain("npm run test:e2e");
  });

  it("documents trigger conditions (nightly, Tier-2 failure, bug report)", () => {
    expect(howTo).toMatch(/nightly/i);
    expect(howTo).toMatch(/tier 2|mock.*fail|fail.*mock/i);
    expect(howTo).toMatch(/bug/i);
  });
});
