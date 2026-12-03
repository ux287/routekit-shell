// backlog.fix.refine-apply-stamps-arch-approved
//
// Real notes in a temp folder under the system temp directory. No subprocess runs here.
// Each matrix test collects its results first, then compares the whole table at once.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

// The real check runs unless a test sets a mode. Arguments are recorded.
const check = vi.hoisted(() => ({ mode: 'real', args: [] }));
vi.mock('../../packages/mcp-rks/src/workflow/arch-verdict.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    storyChangedSinceArch: (parsed, id) => {
      check.args.push(parsed);
      if (check.mode === 'throw') throw new Error('check failed');
      if (check.mode === 'null') return null;
      if (check.mode === 'empty') return {};
      if (check.mode === 'text') return { changed: 'no' };
      return actual.storyChangedSinceArch(parsed, id);
    },
  };
});

import { runRefineApplyTool } from '../../packages/mcp-rks/src/server/refine.mjs';
import { runPlanReadyTool } from '../../packages/mcp-rks/src/server/plan-ready.mjs';
import { assertStoryUnchangedSinceArch } from '../../packages/mcp-rks/src/server/exec.mjs';
import { decideExecStartAction } from '../../packages/mcp-rks/src/server/exec-start-durability.mjs';
import { ARCH_RESERVED_FIELDS } from '../../packages/mcp-rks/src/dendron.mjs';
import { ARCH_SUBJECT_VERSION, noteSubjectDigest, storyChangedSinceArch } from '../../packages/mcp-rks/src/workflow/arch-verdict.mjs';
import { EXEC_START_RESET_PHASES, OPERATION_TRANSITIONS, PHASE_MACHINE, TRANSITION_GRAPH, phaseAllows } from '../../packages/mcp-rks/src/workflow/phases.mjs';
import { canTransition } from '../../packages/mcp-rks/src/workflow/state-machine.mjs';
import { parseFrontmatter, splitNoteFrontmatter } from '../../packages/mcp-rks/src/shared/frontmatter.mjs';
import { chainStateTools } from '../../packages/mcp-rks/src/shared/admission-table.mjs';
import { CHAIN_MACHINE } from '../../packages/mcp-rks/src/shared/governor-state.mjs';

const F = '---';
const BOM = String.fromCharCode(0xfeff);
const ID = 'backlog.fix.approval-fixture';
const ACK = { type: 'acknowledge_multi_file' };
const CLARIFY = { type: 'clarify_ac', data: { criteria: ['A new criterion'] } };
const DEDUP = { type: 'fix_duplicate_frontmatter' };
const FETCH = { type: 'disk_fetch_context', data: { file: 'src/target.mjs' } };
const TEST_FILE = 'tests/unit/sample.test.mjs';
const NUMERIC = { type: 'fix_numeric_assertion', data: { file: TEST_FILE, expected: 1, received: 2 } };
const TEST_SOURCE = 'expect(n).toBe(1);\n';
const ABSENT = Symbol('absent');
const BAD_VERDICTS = ['needs-revision', '', 'bogus', 'Approved', ' approved ', 42, false, []];
const KEPT_PHASES = ['draft', 'ready', 'committed', 'integrated', 'released', 'decomposed', 'mystery', 7, null, ABSENT];
const APPROVAL_KEYS = [...ARCH_RESERVED_FIELDS, 'phase'];
const BODY = '\n\n## Problem\n\nFix src/target.mjs.\n';

let root;
let note;
let target;

const dump = (fm) => yaml.dump(Object.fromEntries(Object.entries(fm).filter(([, v]) => v !== undefined && v !== ABSENT)), { lineWidth: -1 }).trim();
const block = (fm) => [F, dump(fm), F].join('\n');
const text = (fm, body = BODY) => block(fm) + body;
const base = (over = {}) => ({
  id: ID,
  title: 'Fixture',
  targetFiles: [{ path: 'src/target.mjs', op: 'edit', desc: 'Modify target' }],
  testRequirements: ['one'],
  ...over,
});
// An approval recorded against exactly this content.
const approved = (phase, over = {}) => {
  const fm = base({ phase, arch_verdict: 'approved' });
  return { ...fm, arch_subject: noteSubjectDigest(parseFrontmatter(text(fm))), arch_subject_version: String(ARCH_SUBJECT_VERSION), ...over };
};
const setNote = (raw) => {
  fs.rmSync(note, { recursive: true, force: true });
  fs.writeFileSync(note, raw);
};
const bytes = () => fs.readFileSync(note).toString('hex');
const raw = () => fs.readFileSync(note, 'utf8');
const front = () => yaml.load(splitNoteFrontmatter(raw()).frontmatter) || {};
const apply = (...refinements) => runRefineApplyTool({ projectRoot: root, problemId: ID, refinements, projectId: 'p' });
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const show = (v) => (v === ABSENT ? '(absent)' : JSON.stringify(v));
const shownPhase = () => {
  const fm = front();
  return has(fm, 'phase') ? show(fm.phase) : '(absent)';
};
const approvalOf = (fm) => Object.fromEntries(APPROVAL_KEYS.filter((k) => has(fm, k)).map((k) => [k, fm[k]]));
// Apply to a fresh note and describe the outcome.
async function outcome(fm, ...refinements) {
  setNote(text(fm));
  const res = await apply(...refinements);
  return `${res.ok} ${shownPhase()}`;
}
// Run fn once, when apply reads the source file: after the first note read, before the write.
function duringApply(fn) {
  const real = fsp.readFile;
  const state = { hits: 0 };
  vi.spyOn(fsp, 'readFile').mockImplementation(async (p, ...rest) => {
    if (String(p) === target && state.hits++ === 0) fn();
    return real(p, ...rest);
  });
  return state;
}
// Replace the first write of the note. Later writes of it are real.
function onNoteWrite(fn) {
  const real = fsp.writeFile;
  const state = { hits: 0 };
  vi.spyOn(fsp, 'writeFile').mockImplementation(async (p, ...rest) => {
    if (String(p) === note && state.hits++ === 0) return fn(() => real(p, ...rest));
    return real(p, ...rest);
  });
  return state;
}
const resetTestFile = () => fs.writeFileSync(path.join(root, TEST_FILE), TEST_SOURCE);
const testFileText = () => fs.readFileSync(path.join(root, TEST_FILE), 'utf8');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'refine-approval-')));
  for (const d of ['notes', 'src', 'tests/unit']) fs.mkdirSync(path.join(root, d), { recursive: true });
  note = path.join(root, 'notes', `${ID}.md`);
  target = path.join(root, 'src', 'target.mjs');
  fs.writeFileSync(target, 'export const t = 1;\n');
  resetTestFile();
  check.mode = 'real';
  check.args = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('refine apply: phase', { timeout: 30_000 }, () => {
  it('acknowledge sets the flag on draft and ready stories and keeps the phase', async () => {
    const draft = await outcome(base({ phase: 'draft' }), ACK);
    const draftFlag = front().multiFileAcknowledged;
    const ready = await outcome(base({ phase: 'ready' }), ACK);
    expect([draft, draftFlag]).toEqual(['true "draft"', true]);
    expect([ready, front().multiFileAcknowledged]).toEqual(['true "ready"', true]);
  });

  it('a needs-revision or malformed verdict goes to ready or keeps its phase and keeps the verdict', async () => {
    const got = {};
    const want = {};
    for (const phase of [...KEPT_PHASES, ...EXEC_START_RESET_PHASES]) {
      for (const verdict of BAD_VERDICTS) {
        for (const refinement of [ACK, CLARIFY]) {
          const key = `${show(phase)} ${show(verdict)} ${refinement.type}`;
          const result = await outcome(base({ phase, arch_verdict: verdict }), refinement);
          got[key] = `${result} ${show(front().arch_verdict)}`;
          want[key] = `true ${show(EXEC_START_RESET_PHASES.includes(phase) ? 'ready' : phase)} ${show(verdict)}`;
        }
      }
    }
    expect(got).toEqual(want);
  });

  it('phases outside the reset list are kept for an approved or absent verdict', async () => {
    const got = {};
    const want = {};
    for (const phase of KEPT_PHASES) {
      const rows = { approved: approved(phase), absent: base({ phase }), nullVerdict: base({ phase, arch_verdict: null }) };
      for (const [name, fm] of Object.entries(rows)) {
        got[`${show(phase)} ${name}`] = await outcome(fm, ACK);
        want[`${show(phase)} ${name}`] = `true ${show(phase)}`;
      }
    }
    expect(got).toEqual(want);
  });

  it('an approved unchanged story returns to arch-approved and can be planned again', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      const result = await outcome(approved(phase), ACK);
      const ready = await runPlanReadyTool({ projectId: 'p', problemId: ID, projectRoot: root, readOnly: true });
      const blocked = ready.issues.map((i) => i.check).filter((c) => c === 'phase_status' || c === 'story_changed_since_arch');
      got.push([phase, result, blocked, decideExecStartAction(front().phase)]);
    }
    expect(got).toEqual(EXEC_START_RESET_PHASES.map((p) => [p, 'true "arch-approved"', [], { reset: false, advance: true }]));
  });

  it('an approved changed story goes to ready and plan and exec still report the change', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      const result = await outcome(approved(phase), CLARIFY);
      const ready = await runPlanReadyTool({ projectId: 'p', problemId: ID, projectRoot: root, readOnly: true });
      let execError = '';
      try {
        assertStoryUnchangedSinceArch({ frontmatter: front(), body: splitNoteFrontmatter(raw()).body }, ID);
      } catch (e) {
        execError = e.message;
      }
      got.push([phase, result, front().arch_verdict, ready.issues.some((i) => i.check === 'story_changed_since_arch'), execError.includes('story_changed_since_arch')]);
    }
    expect(got).toEqual(EXEC_START_RESET_PHASES.map((p) => [p, 'true "ready"', 'approved', true, true]));
  });

  it('an approval with no version counts as no change', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) got.push(await outcome(approved(phase, { arch_subject_version: undefined }), CLARIFY));
    expect(got).toEqual(EXEC_START_RESET_PHASES.map(() => 'true "arch-approved"'));
  });

  it('a check that throws or gives no true or false answer sends the story to ready', async () => {
    const got = {};
    const want = {};
    for (const mode of ['throw', 'null', 'empty', 'text']) {
      check.mode = mode;
      for (const phase of EXEC_START_RESET_PHASES) {
        const result = await outcome(approved(phase), ACK);
        got[`${mode} ${phase}`] = `${result} ${front().arch_verdict}`;
        want[`${mode} ${phase}`] = 'true "ready" approved';
      }
    }
    expect(got).toEqual(want);
    expect(check.args.length).toBeGreaterThan(0);
  });

  it('no present verdict is left at executing and the exec phase gate refuses the result', async () => {
    const rows = BAD_VERDICTS.map((verdict) => [show(verdict), base({ phase: 'executing', arch_verdict: verdict }), ACK, 'ready']);
    rows.push(['approved unchanged', approved('executing'), ACK, 'arch-approved']);
    rows.push(['approved changed', approved('executing'), CLARIFY, 'ready']);
    rows.push(['approved no version', approved('executing', { arch_subject_version: undefined }), CLARIFY, 'arch-approved']);
    const got = [];
    for (const [name, fm, refinement] of rows) {
      setNote(text(fm));
      const res = await apply(refinement);
      got.push([name, res.ok, front().phase, phaseAllows(front().phase, 'rks_exec')]);
    }
    expect(got).toEqual(rows.map(([name, , , phase]) => [name, true, phase, false]));
    expect(phaseAllows('executing', 'rks_exec')).toBe(true);
  });

  it('a move to ready keeps every ARCH field and reports the move', async () => {
    const filled = Object.fromEntries([...ARCH_RESERVED_FIELDS].map((k) => [k, `value of ${k}`]));
    const got = [];
    const want = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      const rows = [[base({ phase, ...filled, arch_verdict: 'needs-revision' }), ACK], [base({ phase, ...filled, arch_verdict: 'bogus' }), ACK], [approved(phase, { arch_round: 2, arch_ledger: ['k1'] }), CLARIFY]];
      for (const [fm, refinement] of rows) {
        setNote(text(fm));
        const before = approvalOf(front());
        const res = await apply(refinement);
        got.push([res.ok, res.phase, res.phaseChanged, has(res, 'phaseError'), approvalOf(front())]);
        want.push([true, 'ready', true, false, { ...before, phase: 'ready' }]);
      }
    }
    expect(got).toEqual(want);
  });

  it('a story sent to ready stays there when its old text is put back', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      const fm = approved(phase);
      const moved = await outcome(fm, CLARIFY);
      const back = { ...fm, phase: front().phase };
      setNote(text(back));
      const changed = storyChangedSinceArch(parseFrontmatter(raw()), ID).changed;
      const again = await outcome(back, ACK);
      got.push([moved, changed, again, front().arch_verdict]);
    }
    expect(got).toEqual(EXEC_START_RESET_PHASES.map(() => ['true "ready"', false, 'true "ready"', 'approved']));
  });

  it('the move to ready is one recovery edge and not a graph edge', () => {
    const toReady = PHASE_MACHINE.recoveryEdges.filter((e) => e.to === 'ready');
    expect(toReady).toHaveLength(1);
    expect([...toReady[0].from].sort()).toEqual(['executed', 'executing', 'planned']);
    expect(TRANSITION_GRAPH.executing).toEqual(['executed']);
    expect(canTransition('executing', 'ready')).toBe(false);
    expect(OPERATION_TRANSITIONS.qa).toEqual({ from: ['draft'], to: 'ready' });
    expect(OPERATION_TRANSITIONS[toReady[0].name]).toBeUndefined();
    expect(EXEC_START_RESET_PHASES).toEqual(['planned', 'executing', 'executed']);
  });

  it('the check is given the content that is written', async () => {
    await outcome(approved('planned'), ACK, CLARIFY);
    const seen = check.args.at(-1);
    const written = parseFrontmatter(raw());
    expect(written.content).toContain('A new criterion');
    expect(seen.content.trimStart()).toBe(written.content.trimStart());
    expect(seen.data.targetFiles).toEqual(written.data.targetFiles);
    expect(seen.data.testRequirements).toEqual(written.data.testRequirements);
  });

  it('planned executing and executed with no verdict return to arch-approved', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      got.push(await outcome(base({ phase }), CLARIFY));
      got.push(await outcome(base({ phase, arch_verdict: null }), ACK));
    }
    expect(got).toEqual(EXEC_START_RESET_PHASES.flatMap(() => ['true "arch-approved"', 'true "arch-approved"']));
  });

  it('an arch-approved story keeps its phase and every ARCH field', async () => {
    const filled = Object.fromEntries([...ARCH_RESERVED_FIELDS].map((k) => [k, `value of ${k}`]));
    const bad = [];
    for (const verdict of ['approved', null, ABSENT, ...BAD_VERDICTS]) {
      for (const refinement of [ACK, CLARIFY]) {
        const fm = base({ phase: 'arch-approved', ...filled, arch_ledger: ['k1'], arch_round: 2, arch_verdict: verdict });
        setNote(text(fm));
        const before = approvalOf(front());
        const res = await apply(refinement);
        const after = approvalOf(front());
        if (res.ok !== true || JSON.stringify(after) !== JSON.stringify(before)) bad.push([show(verdict), refinement.type, res, after]);
      }
    }
    expect(bad.map((b) => b.slice(0, 2))).toEqual([]);
  });
});

describe('refine apply: duplicate frontmatter', { timeout: 30_000 }, () => {
  const two = (first, second) => block(first) + '\n' + block(second) + BODY;

  it('a second block cannot grant an approval and other fields still merge', async () => {
    const planted = { ...Object.fromEntries([...ARCH_RESERVED_FIELDS].map((k) => [k, 'planted'])), arch_verdict: 'approved', phase: 'arch-approved', title: 'Merged' };
    setNote(two(base({ phase: 'draft' }), planted));
    const alone = await apply(DEDUP);
    const afterAlone = front();
    setNote(two(base({ phase: 'draft' }), planted));
    const mixed = await apply(DEDUP, ACK, CLARIFY);
    const afterMixed = front();
    expect([alone.ok, mixed.ok]).toEqual([true, true]);
    expect([approvalOf(afterAlone), afterAlone.title]).toEqual([{ phase: 'draft' }, 'Merged']);
    expect([approvalOf(afterMixed), afterMixed.title, afterMixed.multiFileAcknowledged]).toEqual([{ phase: 'draft' }, 'Merged', true]);
  });

  it('a second block cannot add change or remove any single approval field', async () => {
    const filled = Object.fromEntries([...ARCH_RESERVED_FIELDS].map((k) => [k, `value of ${k}`]));
    const full = base({ ...filled, arch_verdict: 'approved', phase: 'arch-approved' });
    const bad = [];
    for (const key of APPROVAL_KEYS) {
      for (const value of ['planted', null]) {
        for (const first of [full, { ...full, [key]: undefined }]) {
          for (const extra of [[], [ACK]]) {
            setNote(two(first, { [key]: value, title: 'Merged' }));
            const before = JSON.stringify(approvalOf(front()));
            const res = await apply(DEDUP, ...extra);
            const after = front();
            const same = Object.entries(JSON.parse(before)).every(([k, v]) => JSON.stringify(after[k]) === JSON.stringify(v));
            if (!res.ok || !same || Object.keys(approvalOf(after)).length !== Object.keys(JSON.parse(before)).length || after.title !== 'Merged') bad.push([key, value, extra.length]);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('an unreadable first block is refused and a later block never takes over', async () => {
    const later = block(base({ phase: 'arch-approved', arch_verdict: 'approved' })) + BODY;
    const got = [];
    for (const first of [[F, 'id: [unclosed', F], [F, '', F], [F, 'id: a', 'id: b', F]]) {
      setNote(first.join('\n') + '\n' + later);
      const before = bytes();
      const res = await apply(DEDUP, ACK);
      got.push([res.ok, res.status, bytes() === before]);
    }
    expect(got).toEqual([1, 2, 3].map(() => [false, 'note_frontmatter_unreadable', true]));
  });
});

describe('refine apply: reading the note', () => {
  it('a missing note or a failed first read is an error and writes nothing', async () => {
    const missing = await apply(ACK);
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatch(/not found/i);
    expect(fs.existsSync(note)).toBe(false);
    fs.mkdirSync(note);
    const failed = await apply(ACK);
    expect(failed.ok).toBe(false);
    expect(failed.error).toBeTruthy();
    expect(fs.statSync(note).isDirectory()).toBe(true);
  });

  it('a note with no frontmatter gains no phase and no ARCH field', async () => {
    const hasBlock = () => raw().replace(BOM, '').startsWith(F);
    const got = [];
    const want = [];
    for (const lead of ['', BOM]) {
      for (const refinement of [ACK, CLARIFY]) {
        setNote(lead + '# Title\n\nText.\n');
        const res = await apply(refinement);
        got.push([res.ok, res.phase, res.phaseChanged, has(res, 'phaseError'), hasBlock(), hasBlock() ? approvalOf(front()) : {}, raw().includes('# Title')]);
        want.push([true, null, false, false, refinement === ACK, {}, true]);
      }
      // The CLARIFY apply above added no field, so a second apply must not be refused.
      const again = await apply(ACK);
      got.push([again.ok, again.phase, hasBlock(), approvalOf(front())]);
      want.push([true, null, true, {}]);
    }
    expect(got).toEqual(want);
  });

  it('unreadable frontmatter is refused before anything is written and again on repeat', async () => {
    const good = text(base({ phase: 'arch-approved', arch_verdict: 'approved' }));
    const notes = {
      unclosed: F + '\nid: x\n\nText.\n',
      fenceOnly: F,
      emptyPair: F + '\n' + F + '\n\nText.\n',
      badYaml: [F, 'id: [unclosed', F, '', 'Text.', ''].join('\n'),
      repeatedKey: [F, 'id: a', 'phase: ready', 'phase: arch-approved', F, '', 'Text.', ''].join('\n'),
      scalar: [F, 'just text', F, '', 'Text.', ''].join('\n'),
      array: [F, '- a', '- b', F, '', 'Text.', ''].join('\n'),
      emptyBlock: [F, '', F, '', 'Text.', ''].join('\n'),
      commentOnly: [F, '# nothing', F, '', 'Text.', ''].join('\n'),
      windows: good.replace(/\n/g, '\r\n'),
      byteOrderMark: BOM + good,
    };
    const got = {};
    const want = {};
    for (const [name, content] of Object.entries(notes)) {
      setNote(content);
      resetTestFile();
      const before = bytes();
      const first = await apply(NUMERIC, ACK);
      const second = await apply(NUMERIC, { type: 'add_target_files', data: { files: ['src/target.mjs'] } });
      got[name] = [first.ok, first.status, second.ok, second.status, bytes() === before, testFileText() === TEST_SOURCE];
      want[name] = [false, 'note_frontmatter_unreadable', false, 'note_frontmatter_unreadable', true, true];
    }
    expect(got).toEqual(want);
  });

  it('frontmatter that stops parsing during the loop is refused', async () => {
    setNote(text(base({ phase: 'arch-approved', arch_verdict: 'approved' })));
    const before = bytes();
    const real = yaml.dump;
    let hits = 0;
    vi.spyOn(yaml, 'dump').mockImplementation((value, ...rest) => {
      if (value?.multiFileAcknowledged === true && hits++ === 0) return 'a: [unclosed';
      return real(value, ...rest);
    });
    const res = await apply(ACK);
    expect(hits).toBeGreaterThan(0);
    expect([res.ok, res.status]).toEqual([false, 'note_frontmatter_unreadable']);
    expect(bytes()).toBe(before);
  });
});

describe('refine apply: writing the note', () => {
  it('a note that changed or vanished during the apply is not overwritten', async () => {
    const start = Buffer.concat([Buffer.from(text(base({ phase: 'ready' }))), Buffer.from([0xff, 0x0a])]);
    const flipped = Buffer.from(start);
    flipped[flipped.length - 2] = 0xfe;
    const verdict = Buffer.from(text(base({ phase: 'arch-approved', arch_verdict: 'approved' })));
    const got = [];
    for (const change of [verdict, flipped]) {
      setNote(start);
      const state = duringApply(() => fs.writeFileSync(note, change));
      const res = await apply(FETCH, ACK);
      vi.restoreAllMocks();
      got.push([state.hits > 0, res.ok, res.status, bytes() === change.toString('hex')]);
    }
    expect(got).toEqual([1, 2].map(() => [true, false, 'note_changed_during_apply', true]));
    setNote(start);
    duringApply(() => fs.rmSync(note));
    const gone = await apply(FETCH, ACK);
    vi.restoreAllMocks();
    expect([gone.ok, gone.status, fs.existsSync(note)]).toEqual([false, 'note_changed_during_apply', false]);
    setNote(start);
    duringApply(() => {
      fs.rmSync(note);
      fs.mkdirSync(note);
    });
    const blocked = await apply(FETCH, ACK);
    expect([blocked.ok, blocked.status, fs.statSync(note).isDirectory()]).toEqual([false, 'note_changed_during_apply', true]);
  });

  it('a late refusal says the note was not written and lists the edited test file', async () => {
    setNote(text(base({ phase: 'ready' })));
    const other = text(base({ phase: 'ready', title: 'Other' }));
    const state = duringApply(() => fs.writeFileSync(note, other));
    const res = await apply(NUMERIC, FETCH);
    expect(state.hits).toBeGreaterThan(0);
    expect([res.ok, res.status]).toEqual([false, 'note_changed_during_apply']);
    expect(raw()).toBe(other);
    expect(testFileText()).toContain('toBe(2)');
    expect(JSON.stringify(res)).toContain(TEST_FILE);
    expect(JSON.stringify(res)).toMatch(/not written/i);
    expect(JSON.stringify(res)).not.toMatch(/nothing (was )?(changed|written)/i);
  });

  it('a failed write puts the original bytes back and says so', async () => {
    setNote(Buffer.concat([Buffer.from(text(base({ phase: 'ready' }))), Buffer.from([0xff, 0x0a])]));
    const before = bytes();
    const state = onNoteWrite(async () => {
      fs.writeFileSync(note, 'partial');
      throw new Error('disk full');
    });
    const res = await apply(ACK);
    expect(state.hits).toBeGreaterThan(0);
    expect(res).toMatchObject({ ok: false, noteRestored: true });
    expect(res.error).toContain('disk full');
    expect(bytes()).toBe(before);
  });

  it('a failed write that cannot be undone says the note was not restored', async () => {
    setNote(text(base({ phase: 'ready' })));
    const state = onNoteWrite(async () => {
      fs.rmSync(note);
      fs.mkdirSync(note);
      throw new Error('disk full');
    });
    const res = await apply(ACK);
    expect(state.hits).toBeGreaterThan(0);
    expect(res).toMatchObject({ ok: false, noteRestored: false });
    expect(res.error).toContain('disk full');
  });

  it('a failed or unparseable read-back reports null phase fields and an error', async () => {
    const tampers = [
      () => fs.rmSync(note),
      () => { fs.rmSync(note); fs.mkdirSync(note); },
      () => fs.writeFileSync(note, [F, 'id: [unclosed', F, ''].join('\n')),
    ];
    const got = [];
    for (const tamper of tampers) {
      setNote(text(base({ phase: 'ready' })));
      const state = onNoteWrite(async (write) => {
        await write();
        tamper();
      });
      const res = await apply(ACK);
      vi.restoreAllMocks();
      got.push([state.hits > 0, res.ok, res.phase, res.phaseChanged, typeof res.phaseError, Boolean(res.phaseError)]);
    }
    expect(got).toEqual(tampers.map(() => [true, true, null, null, 'string', true]));
  });

  it('a read-back with another phase reports the phase on disk and an error', async () => {
    const got = [];
    for (const phase of ['draft', ABSENT]) {
      setNote(text(base({ phase: 'ready' })));
      onNoteWrite(async (write) => {
        await write();
        fs.writeFileSync(note, text(base({ phase })));
      });
      const res = await apply(ACK);
      vi.restoreAllMocks();
      got.push([res.ok, res.phase, res.phaseChanged, typeof res.phaseError, Boolean(res.phaseError)]);
    }
    expect(got).toEqual([[true, 'draft', true, 'string', true], [true, null, true, 'string', true]]);
  });

  it('a no-op and an inapplicable refinement write nothing', async () => {
    setNote(text(base({ phase: 'planned' })));
    const before = bytes();
    const noop = await apply(DEDUP);
    const inapplicable = await apply({ type: 'not_a_real_type' });
    expect([noop.ok, noop.status]).toEqual([false, 'refine_noop']);
    expect([inapplicable.ok, inapplicable.status]).toEqual([false, 'refine_inapplicable']);
    expect(bytes()).toBe(before);
  });
});

describe('refine apply: response and admission', () => {
  it('a success reports the phase on disk and whether it changed', async () => {
    const got = [];
    for (const fm of [base({ phase: 'ready' }), base({ phase: 'planned' }), base({ phase: null }), base()]) {
      setNote(text(fm));
      const res = await apply(ACK);
      got.push([res.ok, res.phase, res.phaseChanged, has(res, 'phase'), has(res, 'phaseError')]);
    }
    expect(got).toEqual([
      [true, 'ready', false, true, false],
      [true, 'arch-approved', true, true, false],
      [true, null, false, true, false],
      [true, null, false, true, false],
    ]);
  });

  it('refine apply is admitted in no state of the PO and QA flows', () => {
    const admitted = [];
    for (const flow of ['open', 'qa']) {
      for (const state of Object.keys(CHAIN_MACHINE[flow].states)) {
        if ((chainStateTools(flow, state) || []).includes('rks_refine_apply')) admitted.push(`${flow}.${state}`);
      }
    }
    expect(admitted).toEqual([]);
    expect(chainStateTools('open', 'writing')).toContain('dendron_edit_note');
    expect(chainStateTools('qa', 'researching')).toContain('dendron_edit_note');
    expect(chainStateTools('story', 'refining')).toContain('rks_refine_apply');
  });
});
