/**
 * Witness for backlog.fix.exec-nondry-run-qareview-test-reports-refusal.
 *
 * Reads tests/integration/exec-qa-agent-review-inputs.test.mjs as text and checks that the
 * result.ok assertion of "a non-dry-run exec result carries qaReview" carries a failure
 * message naming exec's refusal fields, with its matcher, its sibling assertions and the
 * test's opening line unchanged. The message template is parsed, not executed: no dynamic code
 * evaluation. The integration test itself is expected to keep failing on
 * staging; this file does not run it. No subprocess spawns. Reads only that one repo file.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const TARGET_REL = 'tests/integration/exec-qa-agent-review-inputs.test.mjs';
const SRC = fs.readFileSync(path.join(REPO_ROOT, TARGET_REL), 'utf8');
const LINES = SRC.split('\n');

const TITLE = 'a non-dry-run exec result carries qaReview';
const OPEN_LINE = `  it("${TITLE}", async () => {`;
const DESCRIBE_LINE = 'describe("exec QA review outcome: qaReview", () => {';
const FIELDS = ['status', 'reason', 'error', 'message', 'hint', 'guardWritesNotCleared', 'unexpectedFiles', 'protectedPaths'];
const NEW_COMMIT_LINE = '    expect(git(projectRoot, "log --all --format=%H -1")).not.toBe(before);';
const QA_REVIEW_LINE = '    expect(result.qaReview).toEqual({ performed: true, verdict: "pass" });';
const MSG_OPEN = 'expect(result.ok, `';
const MSG_CLOSE = '`).toBe(true);';
const PREFIX = 'exec refused: ';

function testBody() {
  const start = LINES.findIndex((line) => line.includes(`"${TITLE}"`));
  if (start === -1) return { start, lines: [] };
  const rest = LINES.slice(start + 1);
  const next = rest.findIndex((line) => /^ {2}(it|test)(\.\w+)?\(/.test(line) || /^\}\);/.test(line));
  const end = next === -1 ? LINES.length : start + 1 + next;
  return { start, lines: LINES.slice(start, end) };
}

function okAssertionLines() {
  return testBody().lines.filter((line) => line.includes('expect(result.ok'));
}

// The template literal (backticks included) passed as expect's second argument.
function messageTemplate() {
  const [line] = okAssertionLines();
  if (!line) return null;
  const open = line.indexOf(MSG_OPEN);
  const close = line.lastIndexOf(MSG_CLOSE);
  if (open === -1 || close <= open) return null;
  return line.slice(open + MSG_OPEN.length - 1, close + 1);
}

// The template must be exactly `exec refused: ${JSON.stringify({ <f>: result.<f>, ... })}`.
const TEMPLATE_RE = /^`exec refused: \$\{JSON\.stringify\(\{ (.+) \}\)\}`$/;
const ENTRY_RE = /^(\w+): result\.(\w+)$/;

// Field names the template passes to JSON.stringify, in source order, parsed from the source text.
// Returns null when the template is outside the grammar above. Nothing is executed.
function templateFields() {
  const template = messageTemplate();
  if (template === null) return null;
  const match = template.match(TEMPLATE_RE);
  if (!match) return null;
  const fields = [];
  for (const entry of match[1].split(', ')) {
    const parts = entry.match(ENTRY_RE);
    if (!parts || parts[1] !== parts[2]) return null;
    fields.push(parts[1]);
  }
  return fields;
}

// Renders the message as the template does: JSON.stringify of { <f>: result.<f>, ... } in source
// order, so fields the result does not carry (undefined) are dropped.
function renderMessage(result) {
  const fields = templateFields();
  if (fields === null) return null;
  return PREFIX + JSON.stringify(Object.fromEntries(fields.map((field) => [field, result[field]])));
}

function assertionOutcome([label, ok]) {
  const message = renderMessage({ ok, status: 'refused' });
  try {
    expect(ok, message).toBe(true);
    return { label, threw: false, carriesMessage: false };
  } catch (err) {
    return { label, threw: true, carriesMessage: String(err && err.message).includes(`${PREFIX}{"status":"refused"}`) };
  }
}

describe('exec non-dry-run qaReview test refusal message', () => {
  it('the result.ok assertion carries the exec refused message and keeps toBe(true)', () => {
    const lines = okAssertionLines();
    expect(lines).toHaveLength(1);
    const trimmed = lines[0].trim();
    expect(trimmed.startsWith('expect(result.ok, `exec refused: ${JSON.stringify({')).toBe(true);
    expect(trimmed.endsWith('})}`).toBe(true);')).toBe(true);
  });

  it('the message renders only the refusal fields the result carries', () => {
    const rendered = renderMessage({ ok: false, status: 'refused', reason: 'story_missing', message: 'm', hint: 'h' });
    expect(rendered).toBe('exec refused: {"status":"refused","reason":"story_missing","message":"m","hint":"h"}');
  });

  it('the message names all eight refusal fields in order', () => {
    const full = Object.fromEntries(FIELDS.map((field) => [field, `v-${field}`]));
    const rendered = renderMessage({ ok: false, ...full });
    expect(typeof rendered).toBe('string');
    expect(rendered.startsWith(PREFIX)).toBe(true);
    expect(Object.keys(JSON.parse(rendered.slice(PREFIX.length)))).toEqual(FIELDS);
  });

  it('the assertion fails exactly when result.ok is not true', () => {
    const cases = [['false', false], ['undefined', undefined], ['null', null], ['string true', 'true'], ['one', 1], ['true', true]];
    const outcomes = cases.map(assertionOutcome);
    expect(outcomes).toHaveLength(6);
    expect(outcomes).toEqual([
      { label: 'false', threw: true, carriesMessage: true },
      { label: 'undefined', threw: true, carriesMessage: true },
      { label: 'null', threw: true, carriesMessage: true },
      { label: 'string true', threw: true, carriesMessage: true },
      { label: 'one', threw: true, carriesMessage: true },
      { label: 'true', threw: false, carriesMessage: false },
    ]);
  });

  it('the new-commit and qaReview assertions are unchanged and are the only other expects', () => {
    const body = testBody().lines;
    expect(body.filter((line) => line.includes('expect('))).toHaveLength(3);
    expect(body).toContain(NEW_COMMIT_LINE);
    expect(body).toContain(QA_REVIEW_LINE);
  });

  it('the test is not skipped and stays in the qaReview describe', () => {
    const { start, lines } = testBody();
    expect(start).toBeGreaterThan(-1);
    expect(lines[0]).toBe(OPEN_LINE);
    const describeAt = LINES.indexOf(DESCRIBE_LINE);
    expect(describeAt).toBeGreaterThan(-1);
    expect(describeAt).toBeLessThan(start);
    const modifiers = LINES.filter((line) => /\b(it|test|describe)\.(skip|todo|fails|only)\b/.test(line));
    expect(modifiers).toEqual([]);
  });
});
