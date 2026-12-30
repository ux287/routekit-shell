/**
 * backlog.fix.review-ac-coverage-per-criterion: mergeReviewCallResults resolves every
 * covered / notCovered / uncertain entry to a criterion of the story's own Acceptance
 * Criteria section and merges per criterion (covered > notCovered > uncertain). An entry
 * that resolves to no criterion is kept as-is in its original list (fail-closed).
 */
import { describe, it, expect } from 'vitest';

const { mergeReviewCallResults, resolveCriterionIndex, assessCriteriaCoverage } = await import('../../packages/mcp-rks/src/server/review.mjs');

const ok = (acCoverage) => ({ ok: true, verdict: 'pass', summary: '', findings: [], acCoverage });
const cov = (over) => ({ assessed: true, covered: [], notCovered: [], uncertain: [], ...over });

const CRITERIA = [
  'AC1 The merge resolves entries to criteria.',
  'AC4 (a)+(c1) The chain machine has no decompose-gated state and no child_active state.',
  'AC6 (a) The handler has no res.decomposed branch.',
  'AC10 (c1) The build prompt has no decompose instruction.',
  'AC11 The Dispatcher docs have no decomposed-return handling.',
];
const merge = (results, criteria = CRITERIA) => mergeReviewCallResults(results, { criteria });

describe('mergeReviewCallResults per-criterion resolution', () => {
  it('a covered paraphrase in one call clears an uncertain quote of the same criterion in another', () => {
    const r = merge([
      ok(cov({ covered: ['AC1: the new merge resolves every entry to a criterion, and a test shows it'] })),
      ok(cov({ uncertain: ['AC1 The merge resolves entries to criteria.'] })),
    ]);
    expect(r.acCoverage.uncertain).toEqual([]);
    expect(r.acCoverage.covered.length).toBeGreaterThan(0);
  });

  it('a covered extension in one call clears a notCovered quote of the same criterion in another', () => {
    const r = merge([
      ok(cov({ covered: ['AC6 (a) The handler has no res.decomposed branch. The noop path is untouched.'] })),
      ok(cov({ notCovered: ['AC6 (a) The handler has no res.decomposed branch.'] })),
    ]);
    expect(r.acCoverage.notCovered).toEqual([]);
    expect(r.acCoverage.covered.length).toBeGreaterThan(0);
  });

  it('a leading label with qualifiers or a colon resolves to its criterion', () => {
    const r = merge([
      ok(cov({ covered: ['AC4: the new test checks that the removed states are absent'] })),
      ok(cov({ uncertain: ['AC4 (a)+(c1) The chain machine has no decompose-gated state and no child'] })),
    ]);
    expect(r.acCoverage.uncertain).toEqual([]);
  });

  it('AC1 does not resolve to AC10 or AC11, and AC10 does not resolve to AC1', () => {
    const a = merge([
      ok(cov({ covered: ['AC1: the merge is per criterion'] })),
      ok(cov({ uncertain: ['AC10 (c1) The build prompt has no decompose instruction.', 'AC11 The Dispatcher docs have no decomposed-return handling.'] })),
    ]);
    expect(a.acCoverage.uncertain).toHaveLength(2);
    const b = merge([
      ok(cov({ covered: ['AC10: the prompt is checked'] })),
      ok(cov({ uncertain: ['AC1 The merge resolves entries to criteria.'] })),
    ]);
    expect(b.acCoverage.uncertain).toHaveLength(1);
  });

  it('a criterion no call covers is notCovered when any call says so, and uncertain otherwise', () => {
    const r = merge([
      ok(cov({ notCovered: ['AC6 (a) The handler has no res.decomposed branch.'] })),
      ok(cov({ uncertain: ['AC6: unclear from this part of the diff'] })),
      ok(cov({ uncertain: ['AC11 The Dispatcher docs have no decomposed-return handling.'] })),
    ]);
    expect(r.acCoverage.notCovered).toHaveLength(1);
    expect(r.acCoverage.uncertain).toHaveLength(1);
    expect(r.acCoverage.uncertain.some((e) => e.startsWith('AC6'))).toBe(false);
  });

  it('an uncertain or notCovered entry that resolves to no criterion is kept in its original list', () => {
    const r = merge([
      ok(cov({ covered: ['AC1: covered'], uncertain: ['[P2] witness hygiene is unclear'] })),
      ok(cov({ notCovered: ['AC99 is not a criterion of this story'] })),
    ]);
    expect(r.acCoverage.uncertain).toContain('[P2] witness hygiene is unclear');
    expect(r.acCoverage.notCovered).toContain('AC99 is not a criterion of this story');
  });
});

// Transcribed from .rks/telemetry/events-2026-12-01.jsonl:827 (review.complete for
// backlog.feat.governor-state-machine-p3; merged lists, no per-call lists are recorded) and
// from the p3 Acceptance Criteria (the dendron_edit_note replace text at :201). Inlined, not
// read at test time: .rks/telemetry is not present in CI.
const P3_CRITERIA = [
  'AC1 (c1) `"decompose"` is not in the refine refinement-type list and not in the `rks_refine_apply` input schema enum (the MCP surface golden is updated to match). An `rks_refine_apply` call with `{ type: "decompose" }` is handled exactly as any other type outside that list, and it writes no note, creates no child story, and sets no `phase` or `decomposed` field.',
  'AC2 (c1) No code under `packages/mcp-rks/src` assigns `phase = "decomposed"` or `decomposed = true` on a story. No helper whose only caller was the handler remains.',
  'AC3 (c1) `rks_refine` never sets `decomposeSuggested` or `decomposeSuggestedReasons`. For a story with a `parent` key, `decomposeReasons` is still `[]`, as today.',
  'AC4 (a)+(c1) The story-flow chain machine in `governor-state.mjs` has no `decompose-gated`, `decomposing` or `child_active` state and no `refine_apply.decomposed`, `refine.decompose_suggested`, `child.complete` or `child.failed` result key. `admission-table.mjs` has no row for those states. The existing chain-machine integrity and liveness invariants (every state reachable, every transition target a defined state) still hold.',
  'AC5 (a) `governor-token.mjs` exports none of `setChildQueue`, `getActiveChild`, `updateChildState`, `advanceToNextChild`, `getChildSummary`, and no session record is given `childQueue` or `activeChildIndex`. `server.mjs` and `ship.mjs` import none of them.',
  'AC6 (a) The `rks_refine_apply` handler in `handlers/planner.mjs` has no `res.decomposed` branch. Its other result transitions (for example `refine_apply.noop`, `refine_apply.inapplicable`) and their telemetry are unchanged.',
  'AC7 (a) `rks_ship` has no `child_active` branch. A successful ship from the states that admit it today behaves exactly as before.',
  'AC8 (b) `rks_plan_review` never returns a suggestion of type `decompose`: the LLM prompt enum is `"add_detail" | "acceptable"`, a missing LLM suggestion falls back to `add_detail`, the suggestion-detail map has no `decompose` entry, and the no-match fallback of `deriveSuggestions` is `[\'use_search_replace\']`.',
  'AC9 (b) The `plan-ready` multi-file suggestion text contains no instruction to decompose into smaller stories, and still names `acknowledge_multi_file`.',
  'AC10 (c1) `.rks/prompts/governor-build.md` contains no instruction to call `rks_refine_apply` with `type: "decompose"`, no `decompose-gated` / Decompose-Gated State section, no Decompose Call Shape section, no "STOP per decompose rule", and no `review` (decomposed) return. `.rks/prompts/governor-po.md` contains no instruction to call `rks_refine_apply` with `type: "decompose"`, and still states the Independent Value test.',
  'AC11 `CLAUDE.md`, `templates/generic/CLAUDE.md`, `templates/base/CLAUDE.md` and `.claude/skills/build/SKILL.md` contain no handling for a Build `review` (decomposed) return.',
  'AC12 (kept) A story at `phase: decomposed` is still refused by `rks_plan` with `story_decomposed`; the `decomposed` phase and its transition remain in `phases.mjs`; `scripts/backlog-archive-sweep.mjs` is unchanged.',
];

const P3_COVERED = [
  'AC6 (a): the res.decomposed branch is removed from the rks_refine_apply handler; the noop and inapplicable escalation code that follows is untouched',
  'AC7 (a): the child_active branch is removed from rks_ship; the ship.ok and ship.failed transitions and their telemetry are unchanged',
  'AC8 (b): the prompt enum is add_detail | acceptable, the missing suggestion falls back to add_detail, the decompose detail entry is removed, and deriveSuggestions falls back to use_search_replace only',
  'AC9 (b): the multi-file suggestion no longer tells the user to decompose and still names acknowledge_multi_file',
  'AC12 (kept) [P1]: neither phases.mjs nor scripts/backlog-archive-sweep.mjs is in the changed-file list, and planner-decomposed-gate.test.mjs passed in the observed run',
  'AC2 (c1) No code under `packages/mcp-rks/src` assigns `phase = "decomposed"` or `decomposed = true` on a story. No helper whose only caller was the handler remains.',
  'AC3 (c1) `rks_refine` never sets `decomposeSuggested` or `decomposeSuggestedReasons`. For a story with a `parent` key, `decomposeReasons` is still `[]`, as today.',
  'AC4 (a)+(c1) The story-flow chain machine in `governor-state.mjs` has no `decompose-gated`, `decomposing` or `child_active` state and no `refine_apply.decomposed`, `refine.decompose_suggested`, `child',
  'AC5 (a) `governor-token.mjs` exports none of `setChildQueue`, `getActiveChild`, `updateChildState`, `advanceToNextChild`, `getChildSummary`, and no session record is given `childQueue` or `activeChild',
  'AC1: the golden enum and descriptions are updated, and the new test shows a decompose refinement is handled the same as an unrecognized type and writes nothing',
  'AC2: the new test scans packages/mcp-rks/src for assignments of phase decomposed or decomposed true, and checks that the handler-only helpers are no longer exported',
  'AC4: the new test checks that the removed states and result keys are absent, that the admission table admits no tool in them, and that validateChainMachine passes; the chain-machine snapshot is update',
  'AC5: the new test checks that the child-queue helpers are not exported, that server.mjs and ship.mjs do not reference them, and that no source mentions childQueue or activeChildIndex',
  'AC6: the decomposed branch test was removed from the planner integration test, and the noop and inapplicable paths still pass in the observed run, including telemetry-lifecycle-gaps',
  'AC7: the SI-TR6 child_active ship test was removed, and the remaining ship integration and unit tests pass in the observed run',
  'AC8: the new test checks the add_detail and acceptable prompt enum and the add_detail fallback',
  'AC10: the new test checks the governor-build.md, template governor-build.md and governor-po.md content',
  'AC11: the new test checks the four Dispatcher doc files for decomposed-return handling',
  'AC12: phases.mjs and backlog-archive-sweep.mjs are not in the changed-file list, and planner-decomposed-gate.test.mjs passed in the observed run [P1]',
  '[P2] decomposer-cleanup.spec.mjs, governor-build-semantic-slugs.test.mjs and decompose-auto-commit.test.mjs are deleted in this part; unit-tier-purity.test.mjs is modified and passed',
  '[P3] the observed run passed all listed witness files',
  '[P4] the new test file spawns no subprocesses',
  'AC9 (b) The `plan-ready` multi-file suggestion text contains no instruction to decompose into smaller stories, and still names `acknowledge_multi_file`.',
];

const P3_UNCERTAIN = [
  'AC1 (c1) `"decompose"` is not in the refine refinement-type list and not in the `rks_refine_apply` input schema enum (the MCP surface golden is updated to match).',
  'AC2 (c1) No code under `packages/mcp-rks/src` assigns `phase = "decomposed"` or `decomposed = true` on a story.',
  'AC3 (c1) `rks_refine` never sets `decomposeSuggested` or `decomposeSuggestedReasons`.',
  'AC4 (a)+(c1) The story-flow chain machine in `governor-state.mjs` has no `decompose-gated`, `decomposing` or `child_active` state',
  'AC5 (a) `governor-token.mjs` exports none of `setChildQueue`, `getActiveChild`, `updateChildState`, `advanceToNextChild`, `getChildSummary`',
  'AC10 (c1) `.rks/prompts/governor-build.md` contains no instruction to call `rks_refine_apply` with `type: "decompose"`',
  'AC11 `CLAUDE.md`, `templates/generic/CLAUDE.md`, `templates/base/CLAUDE.md` and `.claude/skills/build/SKILL.md` contain no handling for a Build `review` (decomposed) return.',
  'AC4 (a)+(c1) The story-flow chain machine in `governor-state.mjs` has no `decompose-gated`, `decomposing` or `child_active` state and no `refine_apply.decomposed`, `refine.decompose_suggested`, `child',
  'AC6 (a) The `rks_refine_apply` handler in `handlers/planner.mjs` has no `res.decomposed` branch.',
  'AC7 (a) `rks_ship` has no `child_active` branch. A successful ship from the states that admit it today behaves exactly as before.',
  'AC8 (b) `rks_plan_review` never returns a suggestion of type `decompose`: the LLM prompt enum is `"add_detail" | "acceptable"`, a missing LLM suggestion falls back to `add_detail`, the suggestion-deta',
  'AC12 (kept) A story at `phase: decomposed` is still refused by `rks_plan` with `story_decomposed`; the `decomposed` phase and its transition remain in `phases.mjs`; `scripts/backlog-archive-sweep.mjs`',
];

describe('resolveCriterionIndex fail-closed resolution', () => {
  const DUP = ['AC4 (a) first item about states.', 'AC4 (b) second item about keys.', 'AC5 the other criterion.'];
  const SHORT = 'Short crit text.';
  const NINETEEN = 'Nineteen chars here';
  const TWENTY = 'Twenty chars exactly';
  const LONG = 'Coverage entries resolve to one criterion only.';

  it('an entry whose leading label two criteria carry resolves to -1 without falling back to text', () => {
    expect(resolveCriterionIndex('AC4: both items are done', DUP)).toBe(-1);
    expect(resolveCriterionIndex('AC4 (a) first item about states.', DUP)).toBe(-1);
  });

  it('a label carried by exactly one criterion still resolves, and AC1, AC10 and AC11 stay distinct', () => {
    expect(resolveCriterionIndex('AC5: covered', DUP)).toBe(2);
    const C = ['AC1 one.', 'AC10 ten.', 'AC11 eleven.'];
    expect(resolveCriterionIndex('AC1: covered', C)).toBe(0);
    expect(resolveCriterionIndex('AC10: covered', C)).toBe(1);
    expect(resolveCriterionIndex('AC11 covered', C)).toBe(2);
  });

  it('an unlabeled strict prefix shorter than 20 characters resolves to -1', () => {
    expect(LONG.slice(0, 19)).toBe('Coverage entries re');
    expect(resolveCriterionIndex('Coverage entries re', [LONG])).toBe(-1);
    expect(resolveCriterionIndex('Coverage', [LONG])).toBe(-1);
  });

  it('an unlabeled entry extending a criterion shorter than 20 characters resolves to -1', () => {
    expect(NINETEEN).toHaveLength(19);
    expect(resolveCriterionIndex(`${NINETEEN} and then some more words`, [NINETEEN])).toBe(-1);
    expect(resolveCriterionIndex(`${SHORT} plus more words here`, [LONG, SHORT])).toBe(-1);
  });

  it('an unlabeled entry exactly equal to a criterion after whitespace collapse resolves regardless of length', () => {
    expect(resolveCriterionIndex('Short   crit\ntext.', [LONG, SHORT])).toBe(1);
    expect(resolveCriterionIndex(SHORT, [LONG, SHORT])).toBe(1);
  });

  it('a strict prefix or extension resolves when the shorter side is at least 20 characters', () => {
    expect(TWENTY).toHaveLength(20);
    expect(resolveCriterionIndex('Coverage entries res', [LONG])).toBe(0);
    expect(resolveCriterionIndex(`${TWENTY} and more words`, [TWENTY])).toBe(0);
  });

  it('an unlabeled entry that matches more than one criterion by the text rule resolves to -1', () => {
    const TWO = [LONG, `${LONG} It also has a second sentence.`];
    expect(resolveCriterionIndex('Coverage entries resolve to one', TWO)).toBe(-1);
    expect(resolveCriterionIndex(`${LONG} It also has a second sentence. And a third.`, TWO)).toBe(-1);
  });

  it('an unlabeled entry exactly equal to one criterion that is also a strict prefix of another resolves to -1', () => {
    const TWO = [LONG, `${LONG} It also has a second sentence.`];
    expect(LONG.length).toBeGreaterThanOrEqual(20);
    expect(resolveCriterionIndex(LONG, TWO)).toBe(-1);
    expect(resolveCriterionIndex(`${LONG} It also has a second sentence.`, TWO)).toBe(-1);
  });
});

describe('criterion coverage through callers fails closed', () => {
  const DUP = ['AC4 (a) first item about states.', 'AC4 (b) second item about keys.'];
  const MIXED = ['AC1 Coverage entries resolve to one criterion only.', 'Short crit text.'];

  it('assessCriteriaCoverage is not allCovered when a criterion is reached only by a sub-minimum text match', () => {
    const r = assessCriteriaCoverage(cov({ covered: ['AC1: done', 'Short'] }), MIXED);
    expect(r.allCovered).toBe(false);
    expect(r.covered).toBe(1);
  });

  it('assessCriteriaCoverage counts no criterion covered through an ambiguous label', () => {
    const r = assessCriteriaCoverage(cov({ covered: ['AC4: both items are done'] }), DUP);
    expect(r.allCovered).toBe(false);
    expect(r.covered).toBe(0);
  });

  it('mergeReviewCallResults keeps an uncertain entry whose only covered counterpart resolved through an ambiguous label', () => {
    const r = merge([ok(cov({ covered: ['AC4: both items are done'] })), ok(cov({ uncertain: ['AC4 (a) first item about states.'] }))], DUP);
    expect(r.acCoverage.uncertain).toContain('AC4 (a) first item about states.');
    expect(r.acCoverage.uncertain).toHaveLength(1);
  });

  it('mergeReviewCallResults keeps an uncertain entry whose only covered counterpart was a sub-minimum text match', () => {
    const r = merge([ok(cov({ covered: ['Short'] })), ok(cov({ uncertain: ['Short crit text.'] }))], MIXED);
    expect(r.acCoverage.uncertain).toContain('Short crit text.');
    expect(r.acCoverage.uncertain).toHaveLength(1);
  });
});

describe('p3 regression fixture', () => {
  it('replaying the p3 covered and uncertain lists against the p3 criteria leaves uncertain and notCovered empty', () => {
    // Pre-change control (no criteria given): the exact-string merge leaves 11 of the 12
    // uncertain entries in place; only the longer AC4 quote is byte-identical to a covered entry.
    const before = mergeReviewCallResults([ok(cov({ covered: P3_COVERED })), ok(cov({ uncertain: P3_UNCERTAIN }))]);
    expect(before.acCoverage.uncertain).toHaveLength(11);
    const r = merge([ok(cov({ covered: P3_COVERED })), ok(cov({ uncertain: P3_UNCERTAIN }))], P3_CRITERIA);
    expect(r.acCoverage.uncertain).toEqual([]);
    expect(r.acCoverage.notCovered).toEqual([]);
  });
});
