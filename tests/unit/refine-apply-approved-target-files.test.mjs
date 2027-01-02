// backlog.fix.refine-apply-keeps-approved-target-files
//
// Real notes in a temp folder under the system temp directory. No subprocess runs here.
// Each table test collects its results first, then compares the whole table at once.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { runRefineApplyTool } from '../../packages/mcp-rks/src/server/refine.mjs';
import { runPlanReadyTool } from '../../packages/mcp-rks/src/server/plan-ready.mjs';
import { assertStoryUnchangedSinceArch } from '../../packages/mcp-rks/src/server/exec.mjs';
import { ARCH_SUBJECT_VERSION, noteSubjectDigest, storyChangedSinceArch } from '../../packages/mcp-rks/src/workflow/arch-verdict.mjs';
import { EXEC_START_RESET_PHASES } from '../../packages/mcp-rks/src/workflow/phases.mjs';
import { ARCH_RESERVED_FIELDS } from '../../packages/mcp-rks/src/dendron.mjs';
import { parseFrontmatter, splitNoteFrontmatter } from '../../packages/mcp-rks/src/shared/frontmatter.mjs';
import { readPlannerNote } from '../../packages/mcp-rks/src/shared/planner-note.mjs';

const F = '---';
const AT = '@'.repeat(2);
const HASHES = '#'.repeat(3);
const ID = 'backlog.fix.approved-list-fixture';
const SKIP = 'arch_approved';
const ABSENT = Symbol('absent');
const ACK = { type: 'acknowledge_multi_file' };
const CLARIFY = { type: 'clarify_ac', data: { criteria: ['A new criterion'] } };
const DEDUP = { type: 'fix_duplicate_frontmatter' };
const UPGRADE = { type: 'upgrade_target_files_format' };
const FETCH = { type: 'disk_fetch_context', data: { file: 'src/target.mjs' } };
const FIX = { type: 'fix_target_files', data: { missingFiles: ['src/missing.mjs'] } };
const add = (...files) => ({ type: 'add_target_files', data: { files } });
const TEXT = ['src/target.mjs', 'src/other.mjs'];
const MIXED = ['src/target.mjs', { path: 'src/other.mjs', op: 'edit' }];
const OBJECTS = [{ path: 'src/target.mjs', op: 'edit', desc: 'Modify target' }, { path: 'src/other.mjs', op: 'edit' }];
const CONVERTED = [
  { path: 'src/target.mjs', op: 'edit', desc: 'Modify target.mjs' },
  { path: 'src/other.mjs', op: 'edit', desc: 'Modify other.mjs' },
];
const MERGED = [{ path: 'src/target.mjs', op: 'edit' }, { path: 'src/other.mjs', op: 'edit' }];
const NOT_APPROVED = [ABSENT, null, 'needs-revision', '', 'bogus', 'Approved', ' approved ', 42, false, []];
const KEPT_PHASES = ['draft', 'ready', 'arch-approved', 'committed', 'integrated', 'released', 'mystery', ABSENT];
const BODY = '\n\n## Problem\n\nFix src/target.mjs.\n';

let root;
let note;
let target;

const dump = (fm) => yaml.dump(Object.fromEntries(Object.entries(fm).filter(([, v]) => v !== undefined && v !== ABSENT)), { lineWidth: -1, noRefs: true }).trim();
const block = (fm) => [F, dump(fm), F].join('\n');
const text = (fm, body = BODY) => block(fm) + body;
const two = (first, second) => block(first) + '\n' + block(second) + BODY;
const base = (over = {}) => ({ id: ID, title: 'Fixture', targetFiles: TEXT, testRequirements: ['one'], ...over });
// An approval recorded against exactly this list and body.
const approved = (phase, targetFiles = TEXT, over = {}, body = BODY) => {
  const fm = base({ phase, targetFiles, arch_verdict: 'approved' });
  return { ...fm, arch_subject: noteSubjectDigest(parseFrontmatter(text(fm, body))), arch_subject_version: String(ARCH_SUBJECT_VERSION), ...over };
};
// backlog.fix.approved-story-refine-to-planner-note: a current approval sends refine output to the planner
// note. Each fresh note starts with none, so rows stand alone. STALE_BODY makes an approval that is not
// current (ARCH saw other text), which is the only approved story refine still writes.
const STALE_BODY = BODY + '\nText ARCH saw before a manual edit.\n';
const plannerNotePath = () => path.join(root, 'notes', `${ID}.planner-note.md`);
const plannerText = () => fs.readFileSync(plannerNotePath(), 'utf8');
const setNote = (value) => {
  fs.rmSync(plannerNotePath(), { force: true });
  fs.writeFileSync(note, value);
};
const bytes = () => fs.readFileSync(note).toString('hex');
const raw = () => fs.readFileSync(note, 'utf8');
const front = () => yaml.load(splitNoteFrontmatter(raw()).frontmatter) || {};
const list = () => front().targetFiles;
const digest = () => noteSubjectDigest(parseFrontmatter(raw()));
const changed = () => storyChangedSinceArch(parseFrontmatter(raw()), ID).changed;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const hasSkip = (res) => has(res, 'targetFilesUpgradeSkipped');
const show = (v) => (v === ABSENT ? '(absent)' : JSON.stringify(v));
const shown = (key) => (has(front(), key) ? show(front()[key]) : '(absent)');
const archFields = () => Object.fromEntries([...ARCH_RESERVED_FIELDS].filter((k) => has(front(), k)).map((k) => [k, front()[k]]));
const apply = (...refinements) => runRefineApplyTool({ projectRoot: root, problemId: ID, refinements, projectId: 'p' });
const planReady = () => runPlanReadyTool({ projectId: 'p', problemId: ID, projectRoot: root, readOnly: true });
const planFlags = async () => (await planReady()).issues.some((i) => i.check === 'story_changed_since_arch');
const execFlags = () => {
  try {
    assertStoryUnchangedSinceArch({ frontmatter: front(), body: splitNoteFrontmatter(raw()).body }, ID);
    return false;
  } catch (e) {
    return e.message.includes('story_changed_since_arch');
  }
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'refine-approved-list-')));
  for (const d of ['notes', 'src']) fs.mkdirSync(path.join(root, d), { recursive: true });
  note = path.join(root, 'notes', `${ID}.md`);
  target = path.join(root, 'src', 'target.mjs');
  fs.writeFileSync(target, 'export const t = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'other.mjs'), 'export const o = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'third.mjs'), 'export const h = 1;\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('refine apply: automatic conversion', { timeout: 30_000 }, () => {
  it('an approved story with a text list keeps its list and its approval', async () => {
    setNote(text(approved('planned')));
    const before = digest();
    const res = await apply(ACK);
    expect(res.ok).toBe(true);
    expect(res.targetFilesUpgradeSkipped).toBe(SKIP);
    expect(list()).toEqual(TEXT);
    expect(front().multiFileAcknowledged).toBeUndefined();
    expect(plannerText()).toContain('### multi-file-ack: ');
    expect(digest()).toBe(before);
    expect(changed()).toBe(false);
    expect([await planFlags(), execFlags()]).toEqual([false, false]);
  });

  it('an approved text or mixed list is kept at every phase', async () => {
    const got = {};
    const want = {};
    for (const [name, files] of Object.entries({ TEXT, MIXED })) {
      for (const phase of [...EXEC_START_RESET_PHASES, ...KEPT_PHASES]) {
        for (const refinement of [ACK, FETCH]) {
          setNote(text(approved(phase, files)));
          const res = await apply(refinement);
          const key = `${name} ${show(phase)} ${refinement.type}`;
          got[key] = [res.ok, res.targetFilesUpgradeSkipped, list(), shown('phase'), changed()];
          // backlog.fix.refine-keeps-approved-story-plannable: planned, executing and executed go back to arch-approved.
          want[key] = [true, SKIP, files, show(EXEC_START_RESET_PHASES.includes(phase) ? 'arch-approved' : phase), false];
        }
      }
    }
    expect(EXEC_START_RESET_PHASES).toEqual(['planned', 'executing', 'executed']);
    expect(got).toEqual(want);
  });

  it('an approved story that had already changed keeps its list and is still reported', async () => {
    const got = [];
    const want = [];
    for (const files of [TEXT, MIXED]) {
      for (const phase of [...EXEC_START_RESET_PHASES, 'arch-approved', 'ready', 'draft']) {
        setNote(text(approved(phase, files), BODY + '\nChanged later.\n'));
        const res = await apply(ACK);
        got.push([phase, res.ok, res.targetFilesUpgradeSkipped, list(), front().phase, front().arch_verdict, changed(), await planFlags(), execFlags()]);
        want.push([phase, true, SKIP, files, EXEC_START_RESET_PHASES.includes(phase) ? 'ready' : phase, 'approved', true, true, true]);
      }
    }
    expect(got).toEqual(want);
  });

  it('an approval with no subject or no version or an old version is not converted', async () => {
    const rows = [
      [{ arch_subject: undefined }, 'arch-approved'],
      [{ arch_subject: null }, 'arch-approved'],
      [{ arch_subject_version: undefined }, 'arch-approved'],
      [{ arch_subject_version: '1' }, 'ready'],
    ];
    const got = [];
    for (const [over] of rows) {
      setNote(text(approved('planned', TEXT, over)));
      const res = await apply(ACK);
      got.push([res.ok, res.targetFilesUpgradeSkipped, list(), front().phase]);
    }
    expect(got).toEqual(rows.map(([, phase]) => [true, SKIP, TEXT, phase]));
  });

  it('a story that is not approved is converted as before and gains no approval', async () => {
    const got = {};
    const want = {};
    for (const verdict of NOT_APPROVED) {
      for (const phase of [...EXEC_START_RESET_PHASES, ...KEPT_PHASES]) {
        setNote(text(base({ phase, arch_verdict: verdict })));
        const res = await apply(ACK);
        const key = `${show(verdict)} ${show(phase)}`;
        const none = verdict === ABSENT || verdict === null;
        const end = EXEC_START_RESET_PHASES.includes(phase) ? (none ? 'arch-approved' : 'ready') : phase;
        got[key] = [res.ok, hasSkip(res), list(), shown('arch_verdict'), shown('phase')];
        want[key] = [true, false, CONVERTED, show(verdict), show(end)];
      }
    }
    expect(Object.keys(got)).toHaveLength(NOT_APPROVED.length * 11);
    expect(got).toEqual(want);
  });

  it('a mixed list on a story that is not approved is left alone with no skip field', async () => {
    const got = [];
    for (const verdict of NOT_APPROVED) {
      setNote(text(base({ phase: 'ready', targetFiles: MIXED, arch_verdict: verdict })));
      const res = await apply(ACK);
      got.push([res.ok, hasSkip(res), list(), shown('arch_verdict')]);
    }
    expect(got).toEqual(NOT_APPROVED.map((v) => [true, false, MIXED, show(v)]));
  });

  it('object missing empty and non-list values are left alone with no skip field', async () => {
    const values = [OBJECTS, [OBJECTS[0], 'src/other.mjs'], undefined, null, [], 'src/target.mjs', { a: 1 }, 7];
    const got = [];
    const want = [];
    for (const verdict of ['approved', ABSENT, 'needs-revision', 'Approved']) {
      for (const value of values) {
        setNote(text(base({ phase: 'ready', targetFiles: value, arch_verdict: verdict })));
        const res = await apply(ACK);
        got.push([res.ok, hasSkip(res), list(), front().phase]);
        want.push([true, false, value, 'ready']);
      }
    }
    expect(got).toEqual(want);
  });

  it('an approved object list keeps its approval as before', async () => {
    const got = [];
    for (const phase of EXEC_START_RESET_PHASES) {
      setNote(text(approved(phase, OBJECTS)));
      const res = await apply(ACK);
      got.push([res.ok, hasSkip(res), list(), front().phase, changed()]);
    }
    expect(got).toEqual(EXEC_START_RESET_PHASES.map(() => [true, false, OBJECTS, 'arch-approved', false]));
  });

  it('a second frontmatter block cannot change which rule applies', async () => {
    const got = [];
    const want = [];
    for (const extra of [[ACK], [DEDUP], [DEDUP, ACK], [ACK, DEDUP]]) {
      for (const planted of ['needs-revision', null, 'bogus']) {
        setNote(two(approved('ready'), { arch_verdict: planted, title: 'Merged' }));
        const res = await apply(...extra);
        got.push([res.ok, res.targetFilesUpgradeSkipped, list(), front().arch_verdict]);
        want.push([true, SKIP, TEXT, 'approved']);
      }
      for (const first of [ABSENT, 'needs-revision', 'Approved']) {
        setNote(two(base({ phase: 'ready', arch_verdict: first }), { arch_verdict: 'approved', title: 'Merged' }));
        const res = await apply(...extra);
        got.push([res.ok, hasSkip(res), list(), shown('arch_verdict')]);
        want.push([true, false, CONVERTED, show(first)]);
      }
    }
    expect(got).toEqual(want);
  });
});

describe('refine apply: refinements on an approved list', { timeout: 30_000 }, () => {
  it('adding a file or changing an entry writes objects and the change is reported', async () => {
    const adds = [
      [TEXT, add('src/third.mjs'), [...MERGED, { path: 'src/third.mjs', op: 'edit' }]],
      [TEXT, add({ path: 'src/target.mjs', op: 'edit', desc: 'New words' }), [{ path: 'src/target.mjs', op: 'edit', desc: 'New words' }, MERGED[1]]],
      [TEXT, add({ path: 'src/target.mjs', op: 'create' }), [{ path: 'src/target.mjs', op: 'create' }, MERGED[1]]],
      [MIXED, add('src/third.mjs'), [...MERGED, { path: 'src/third.mjs', op: 'edit' }]],
      [OBJECTS, add('src/target.mjs'), MERGED],
    ];
    const got = [];
    const want = [];
    for (const [files, refinement, written] of adds) {
      for (const phase of [...EXEC_START_RESET_PHASES, 'arch-approved']) {
        for (const extra of [[], [ACK]]) {
          setNote(text(approved(phase, files, { arch_round: 2, arch_ledger: ['k1'] }, STALE_BODY)));
          const before = JSON.stringify(archFields());
          const res = await apply(refinement, ...extra);
          got.push([res.ok, hasSkip(res), list(), front().phase, JSON.stringify(archFields()) === before, changed(), await planFlags(), execFlags()]);
          want.push([true, false, written, phase === 'arch-approved' ? phase : 'ready', true, true, true, true]);
        }
      }
    }
    expect(got).toHaveLength(40);
    expect(got).toEqual(want);
  });

  it('adding only files already listed the same way changes nothing', async () => {
    const rows = [
      [TEXT, add('src/other.mjs')],
      [TEXT, add('src/other.mjs', 'src/target.mjs')],
      [TEXT, add({ path: 'src/target.mjs', op: 'edit' })],
      [MIXED, add('src/target.mjs', 'src/other.mjs')],
      [OBJECTS, add(OBJECTS[0])],
    ];
    const got = [];
    for (const [files, refinement] of rows) {
      for (const phase of ['planned', 'arch-approved']) {
        setNote(text(approved(phase, files)));
        const before = bytes();
        const res = await apply(refinement);
        got.push([res.ok, res.status, hasSkip(res), bytes() === before]);
      }
    }
    expect(got).toEqual(rows.flatMap(() => [1, 2].map(() => [false, 'needs_po_arch', false, true])));
  });

  it('adding listed files together with an acknowledgment keeps the stored list', async () => {
    const got = [];
    const want = [];
    for (const files of [TEXT, MIXED, OBJECTS]) {
      for (const order of [(a) => [a, ACK], (a) => [ACK, a]]) {
        setNote(text(approved('planned', files)));
        const res = await apply(...order(add(files[1])));
        got.push([res.ok, res.status, res.targetFilesUpgradeSkipped, list(), front().phase, front().multiFileAcknowledged, changed(), fs.existsSync(plannerNotePath())]);
        want.push([false, 'needs_po_arch', undefined, files, 'planned', undefined, false, false]);
      }
    }
    expect(got).toEqual(want);
  });

  it('a merge that brings in another list is written and the change is reported', async () => {
    const rows = [
      [TEXT, ['src/third.mjs'], SKIP],
      [OBJECTS, ['src/third.mjs'], SKIP],
      [TEXT, [{ path: 'src/third.mjs', op: 'edit' }], undefined],
    ];
    const got = [];
    const want = [];
    for (const [first, second, skip] of rows) {
      for (const phase of EXEC_START_RESET_PHASES) {
        setNote(two(approved(phase, first), { targetFiles: second }));
        const res = await apply(DEDUP);
        got.push([res.ok, res.targetFilesUpgradeSkipped, list(), front().phase, front().arch_verdict, changed(), execFlags()]);
        want.push([true, skip, second, 'ready', 'approved', true, true]);
      }
    }
    expect(got).toEqual(want);
  });

  it('asking for the upgrade does not convert an approved list', async () => {
    setNote(text(approved('planned')));
    const before = bytes();
    const alone = await apply(UPGRADE);
    expect([alone.ok, hasSkip(alone), bytes() === before]).toEqual([false, false, true]);
    const got = [];
    for (const refinements of [[UPGRADE, ACK], [ACK, UPGRADE]]) {
      setNote(text(approved('planned')));
      const res = await apply(...refinements);
      got.push([res.ok, res.status, res.targetFilesUpgradeSkipped, list(), front().phase, changed()]);
    }
    expect(got).toEqual([1, 2].map(() => [false, 'needs_po_arch', undefined, TEXT, 'planned', false]));
  });

  it('a body change on an approved text list is still reported', async () => {
    const got = [];
    const want = [];
    for (const refinement of [CLARIFY, FIX]) {
      for (const phase of [...EXEC_START_RESET_PHASES, 'arch-approved']) {
        setNote(text(approved(phase, TEXT, {}, STALE_BODY)));
        const res = await apply(refinement);
        got.push([refinement.type, res.ok, res.targetFilesUpgradeSkipped, list(), front().phase, changed(), await planFlags(), execFlags()]);
        want.push([refinement.type, true, SKIP, TEXT, phase === 'arch-approved' ? phase : 'ready', true, true, true]);
      }
    }
    expect(got).toEqual(want);
  });

  it('adding listed files on a story that is not approved still writes objects', async () => {
    const got = [];
    for (const verdict of NOT_APPROVED) {
      setNote(text(base({ phase: 'ready', arch_verdict: verdict })));
      const res = await apply(add('src/other.mjs'));
      got.push([res.ok, hasSkip(res), list(), shown('arch_verdict'), front().phase]);
    }
    expect(got).toEqual(NOT_APPROVED.map((v) => [true, false, MERGED, show(v), 'ready']));
  });
});

describe('refine apply: skip report and plan gates', { timeout: 30_000 }, () => {
  it('a no-op or a refusal has no skip field and writes nothing', async () => {
    const good = text(approved('planned'));
    const got = [];
    const run = async (start, ...refinements) => {
      setNote(start);
      const before = bytes();
      const res = await apply(...refinements);
      got.push([res.ok, res.status ?? null, hasSkip(res), bytes() === before]);
    };
    await run(good, DEDUP);
    await run(good, { type: 'not_a_real_type' });
    await run([F, 'id: [unclosed', F, '', 'Text.', ''].join('\n'), ACK);
    expect(got).toEqual([
      [false, 'needs_po_arch', false, true],
      [false, 'refine_inapplicable', false, true],
      [false, 'note_frontmatter_unreadable', false, true],
    ]);
  });

  it('a note that changed during the apply or a failed write has no skip field', async () => {
    const good = text(approved('planned'));
    const other = text(approved('planned', OBJECTS));
    const realRead = fsp.readFile;
    let reads = 0;
    setNote(good);
    vi.spyOn(fsp, 'readFile').mockImplementation(async (p, ...rest) => {
      if (String(p) === target && reads++ === 0) setNote(other);
      return realRead(p, ...rest);
    });
    const moved = await apply(FETCH, ACK);
    vi.restoreAllMocks();
    expect(reads).toBeGreaterThan(0);
    expect([moved.ok, moved.status, hasSkip(moved), raw() === other]).toEqual([false, 'note_changed_during_apply', false, true]);
    const realWrite = fsp.writeFile;
    let writes = 0;
    setNote(good);
    // A current approval writes only the planner note, so that is the write that fails here.
    vi.spyOn(fsp, 'writeFile').mockImplementation(async (p, ...rest) => {
      if (String(p) === plannerNotePath() && writes++ === 0) throw new Error('disk full');
      return realWrite(p, ...rest);
    });
    const failed = await apply(ACK);
    expect(writes).toBeGreaterThan(0);
    expect([failed.ok, failed.noteRestored, hasSkip(failed), raw() === good, fs.existsSync(plannerNotePath())]).toEqual([false, true, false, true, false]);
  });

  it('plan_ready accepts an acknowledged approved story with three text targets', async () => {
    const files = ['src/target.mjs', 'src/other.mjs', 'src/third.mjs'];
    const names = ['t', 'o', 'h'];
    const edits = files.map((f, i) => [`${HASHES} ${f}`, '', `${AT}SEARCH`, `export const ${names[i]} = 1;`, `${AT}REPLACE`, `export const ${names[i]} = 2;`, `${AT}END`, ''].join('\n'));
    const body = `\n\n## Problem\n\nFix three files.\n\n## Changes\n\n${edits.join('\n')}`;
    setNote(text(approved('arch-approved', files, {}, body), body));
    const first = await planReady();
    expect(first.issues.map((i) => i.check)).toEqual(['multi_file_blocked']);
    const res = await apply(ACK);
    const after = await planReady();
    expect([res.ok, res.targetFilesUpgradeSkipped, list()]).toEqual([true, SKIP, files]);
    expect(after.issues).toEqual([]);
    expect(after.ready).toBe(true);
  });

  it('the digest still tells text from objects and its version is unchanged', () => {
    const of = (targetFiles) => noteSubjectDigest(parseFrontmatter(text(base({ targetFiles }))));
    expect(ARCH_SUBJECT_VERSION).toBe(2);
    expect(of(TEXT)).toBe(of([...TEXT]));
    expect(of(TEXT)).not.toBe(of(CONVERTED));
    expect(of(TEXT)).not.toBe(of(MIXED));
  });
});

// backlog.fix.approved-story-refine-to-planner-note (part 2): the readers of the planner note.
describe('refine apply: planner note readers', { timeout: 30_000 }, () => {
  const ANCHOR = { type: 'add_search_pattern', data: { file: 'src/target.mjs', anchors: ['export const t = 1;'] } };

  it('target list and criteria changes on an approved story return needs_po_arch', async () => {
    const refused = [add('src/third.mjs'), FIX, CLARIFY, UPGRADE, DEDUP, { type: 'add_test_requirements', data: { requirements: ['two'] } }, { type: 'fix_vague_tests' }];
    const got = [];
    for (const refinement of refused) {
      for (const files of [TEXT, OBJECTS]) {
        setNote(text(approved('arch-approved', files)));
        const before = bytes();
        const res = await apply(refinement);
        got.push([refinement.type, res.ok, res.status, res.refused, bytes() === before, fs.existsSync(plannerNotePath())]);
      }
    }
    expect(got).toEqual(refused.flatMap((r) => [1, 2].map(() => [r.type, false, 'needs_po_arch', [r.type], true, false])));
  });

  it('plan_ready accepts a multi-file ack from the planner note', async () => {
    const files = ['src/target.mjs', 'src/other.mjs', 'src/third.mjs'];
    const names = ['t', 'o', 'h'];
    const edits = files.map((f, i) => [`${HASHES} ${f}`, '', `${AT}SEARCH`, `export const ${names[i]} = 1;`, `${AT}REPLACE`, `export const ${names[i]} = 2;`, `${AT}END`, ''].join('\n'));
    const body = `\n\n## Problem\n\nFix three files.\n\n## Changes\n\n${edits.join('\n')}`;
    setNote(text(approved('arch-approved', files, {}, body), body));
    const before = bytes();
    expect((await planReady()).issues.map((i) => i.check)).toEqual(['multi_file_blocked']);
    const res = await apply(ACK);
    const after = await planReady();
    expect([res.ok, bytes() === before, front().multiFileAcknowledged]).toEqual([true, true, undefined]);
    expect(after.issues).toEqual([]);
    expect(after.ready).toBe(true);
    // A stale planner note does not count.
    fs.writeFileSync(plannerNotePath(), plannerText().replace(/^archSubject: .*$/m, 'archSubject: "sha256:old"'));
    expect((await planReady()).issues.map((i) => i.check)).toEqual(['multi_file_blocked']);
  });

  // backlog.fix.planner-note-outdated-anchor-replaceable: an anchor apply for a file replaces that file's
  // anchors that are no longer in it. Items are read with readPlannerNote, never by a text search.
  const items = () => readPlannerNote(root, ID).items.map((i) => [i.kind, i.path, i.content]);
  const anchorsOf = (file) => items().filter(([kind, p]) => kind === 'anchor' && p === file).map(([, , c]) => c);
  const anchorFor = (file, ...anchors) => ({ type: 'add_search_pattern', data: { file, anchors } });

  it('add_search_pattern replaces an outdated anchor of its file and keeps every other item', async () => {
    setNote(text(approved('arch-approved')));
    const before = bytes();
    expect((await apply(ANCHOR, anchorFor('src/other.mjs', 'export const o = 1;'), FETCH)).ok).toBe(true);
    expect(anchorsOf('src/target.mjs')).toEqual(['export const t = 1;']);
    fs.writeFileSync(target, 'export const t = 2;\n');
    const res = await apply(anchorFor('src/target.mjs', 'export const t = 2;'));
    expect(res.ok).toBe(true);
    expect(anchorsOf('src/target.mjs')).toEqual(['export const t = 2;']);
    expect(anchorsOf('src/other.mjs')).toEqual(['export const o = 1;']);
    expect(items().filter(([kind]) => kind === 'context')).toEqual([['context', 'src/target.mjs', 'src/target.mjs']]);
    expect(readPlannerNote(root, ID).orphanFences).toEqual([]);
    expect(bytes()).toBe(before);
  });

  it('anchors still in the file are kept when an outdated one is replaced', async () => {
    setNote(text(approved('arch-approved')));
    fs.writeFileSync(target, 'export const t = 1;\nexport const u = 1;\n');
    expect((await apply(anchorFor('src/target.mjs', 'export const t = 1;', 'export const u = 1;'))).ok).toBe(true);
    fs.writeFileSync(target, 'export const t = 1;\nexport const u = 2;\n');
    expect((await apply(anchorFor('src/target.mjs', 'export const u = 2;'))).ok).toBe(true);
    expect(anchorsOf('src/target.mjs')).toEqual(['export const t = 1;', 'export const u = 2;']);
  });

  it('a removal-only apply drops the emptied section and leaves the note text as it was before that section', async () => {
    setNote(text(approved('arch-approved')));
    fs.writeFileSync(target, 'export const t = 1;\nexport const u = 1;\n');
    expect((await apply(anchorFor('src/target.mjs', 'export const t = 1;'))).ok).toBe(true);
    const beforeSection = plannerText();
    expect((await apply(anchorFor('src/target.mjs', 'export const u = 1;'))).ok).toBe(true);
    expect(plannerText().match(/^## Refinement /gm)).toHaveLength(2);
    fs.writeFileSync(target, 'export const t = 1;\nexport const u = 2;\n');
    // The supplied anchor is already in the note; only the outdated one goes.
    const res = await apply(anchorFor('src/target.mjs', 'export const t = 1;'));
    expect(res.ok).toBe(true);
    expect(res.plannerNoteItemsAdded).toEqual([]);
    expect(plannerText()).toBe(beforeSection);
  });

  it('verify_search_patterns also replaces an outdated anchor of its file', async () => {
    setNote(text(approved('arch-approved')));
    expect((await apply(ANCHOR)).ok).toBe(true);
    fs.writeFileSync(target, 'export const t = 2;\n');
    const res = await apply({ type: 'verify_search_patterns', data: { file: 'src/target.mjs', anchors: ['export const t = 2;'] } });
    expect(res.ok).toBe(true);
    expect(anchorsOf('src/target.mjs')).toEqual(['export const t = 2;']);
  });

  it('an apply for another file leaves an outdated anchor of a different file in place', async () => {
    setNote(text(approved('arch-approved')));
    expect((await apply(ANCHOR)).ok).toBe(true);
    fs.writeFileSync(target, 'export const t = 2;\n');
    expect((await apply(anchorFor('src/other.mjs', 'export const o = 1;'))).ok).toBe(true);
    expect(anchorsOf('src/target.mjs')).toEqual(['export const t = 1;']);
    expect(anchorsOf('src/other.mjs')).toEqual(['export const o = 1;']);
  });

  it('plan_ready raises planner_note_changed_by_hook for an anchor that no longer matches', async () => {
    setNote(text(approved('arch-approved')));
    const res = await apply(ANCHOR);
    expect(res.ok).toBe(true);
    const hookChecks = async () => (await planReady()).issues.filter((i) => i.check === 'planner_note_changed_by_hook');
    expect(await hookChecks()).toEqual([]);
    const written = plannerText();
    // What a formatter might do: change the anchor inside the fence.
    fs.writeFileSync(plannerNotePath(), written.replace('export const t = 1;', 'export const t = 1 ;'));
    const changedAnchor = await hookChecks();
    expect(changedAnchor).toHaveLength(1);
    expect(changedAnchor[0]).toMatchObject({ item: 'anchor: src/target.mjs', file: 'src/target.mjs', ignoreLine: 'notes/*.planner-note.md' });
    expect((await planReady()).ready).toBe(false);
    // Or break the heading, so the fence is left outside any item.
    fs.writeFileSync(plannerNotePath(), written.replace('### anchor: src/target.mjs', '### Anchor src/target.mjs'));
    const orphan = await hookChecks();
    expect(orphan).toHaveLength(1);
    expect(orphan[0].file).toBe(`notes/${ID}.planner-note.md`);
  });

  // backlog.fix.planner-note-survives-prettier: a path= value that does not decode leaves the fence
  // outside every item, and plan_ready stops on it.
  it('plan_ready raises planner_note_changed_by_hook for a fence whose path value does not decode', async () => {
    setNote(text(approved('arch-approved')));
    const res = await apply(ANCHOR);
    expect(res.ok).toBe(true);
    const hookChecks = async () => (await planReady()).issues.filter((i) => i.check === 'planner_note_changed_by_hook');
    expect(await hookChecks()).toEqual([]);
    const written = plannerText();
    expect(written).toMatch(/^`{3,}rks-anchor path=src%2Ftarget\.mjs$/m);
    fs.writeFileSync(plannerNotePath(), written.replace(/^(`{3,}rks-anchor) path=\S+$/m, '$1 path=%E0%A4%A'));
    expect(readPlannerNote(root, ID).items.filter((i) => i.kind === 'anchor')).toEqual([]);
    const issues = await hookChecks();
    expect(issues).toHaveLength(1);
    expect(issues[0].file).toBe(`notes/${ID}.planner-note.md`);
    expect((await planReady()).ready).toBe(false);
  });
});
