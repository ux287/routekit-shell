/**
 * backlog.fix.offrail-fixture-approved-block-helper: the shared off-rail fixture helper.
 *
 * An off-rail fixture's story note must approve, with real blocks, every byte the fixture writes to a
 * checked target. These builders produce that note text from the fixture's own base bytes and written
 * bytes, then read it back with the parsers the ship uses and throw unless the result reproduces the
 * written bytes. A fixture therefore cannot carry a block that does not produce what it writes.
 *
 * Block markers and code fences are built from parts, never written literally, so this source can sit
 * inside a story note's create block without ending it.
 */
import { extractExplicitEdits } from "../../packages/mcp-rks/src/llm/reviewer.mjs";
import { extractCreateFileBlocks } from "../../packages/mcp-rks/src/server/planner-utils.mjs";

const MARK = "@@";
const SEARCH_LINE = `${MARK}SEARCH`;
const REPLACE_LINE = `${MARK}REPLACE`;
const END_LINE = `${MARK}END`;
const FENCE = "`".repeat(3);
const CREATE_DIRECTIVE = ["//", "CREATE", "FILE:"].join(" ");

const refuse = (message) => {
  throw new Error(`approved-edit-block: ${message}`);
};

const toLf = (text) => String(text).replace(/\r\n/g, "\n");

/** The comparison the guard makes: CRLF read as LF, trailing newlines ignored. */
export const normalizeApproved = (text) => toLf(text).replace(/\n+$/, "");

const assertEmbeddable = (label, text) => {
  for (const line of toLf(text).split("\n")) {
    if (line.startsWith(MARK)) refuse(`${label} has a line starting with ${MARK}, which would end the block early`);
    if (line.trimStart().startsWith(FENCE)) refuse(`${label} has a code-fence line, which the parser strips`);
  }
};

const assertTargets = (targets, fields) => {
  if (!Array.isArray(targets) || targets.length === 0) refuse("expected a non-empty array of targets");
  const seen = new Set();
  for (const target of targets) {
    if (!target || typeof target.path !== "string" || !target.path) refuse("every target needs a path");
    if (/\s/.test(target.path)) refuse(`path ${target.path} contains whitespace`);
    if (seen.has(target.path)) refuse(`path ${target.path} is listed twice`);
    seen.add(target.path);
    for (const field of fields) {
      if (typeof target[field] !== "string") refuse(`${target.path}: ${field} must be a string`);
    }
  }
};

/**
 * Apply parsed edits the guard's way: each SEARCH must occur exactly once in the text at its turn, and
 * the REPLACE is spliced in by slicing, so `$&` and `$1` stay literal.
 * @param {string} base
 * @param {{ search: string, replace: string }[]} edits
 * @returns {string}
 */
export const applyApprovedEdits = (base, edits) => {
  let text = toLf(base);
  for (const { search, replace } of edits) {
    if (!search) refuse("a SEARCH is empty");
    const at = text.indexOf(search);
    if (at === -1) refuse("a SEARCH does not occur in the base");
    if (text.indexOf(search, at + 1) !== -1) refuse("a SEARCH occurs more than once in the base");
    text = text.slice(0, at) + replace + text.slice(at + search.length);
  }
  return text;
};

/**
 * One full, non-identity SEARCH/REPLACE block per target under a `### <path>` heading: SEARCH is the
 * whole base, REPLACE the whole written content. Self-checked through extractExplicitEdits.
 * @param {{ path: string, base: string, written: string }[]} targets
 * @returns {string} note text
 */
export const approvedEditBlocks = (targets) => {
  assertTargets(targets, ["base", "written"]);
  const parts = [];
  for (const { path, base, written } of targets) {
    const search = toLf(base).trimEnd();
    const replace = toLf(written).trimEnd();
    if (!search) refuse(`${path}: the base is empty, so a SEARCH cannot anchor in it`);
    if (normalizeApproved(base) === normalizeApproved(written)) refuse(`${path}: base and written are the same, which is an identity block`);
    assertEmbeddable(`${path} base`, search);
    assertEmbeddable(`${path} written`, replace);
    parts.push([`### ${path}`, SEARCH_LINE, search, REPLACE_LINE, replace, END_LINE].join("\n"));
  }
  const text = `${parts.join("\n\n")}\n`;
  const edits = extractExplicitEdits(text, null, targets.map((t) => t.path));
  if (edits.length !== targets.length) refuse(`the parser read ${edits.length} blocks for ${targets.length} targets`);
  for (const { path, base, written } of targets) {
    const own = edits.filter((e) => e.file === path);
    if (own.length !== 1) refuse(`${path}: the parser read ${own.length} blocks for this target, expected 1`);
    if (own[0].search === own[0].replace) refuse(`${path}: the parser read an identity block`);
    if (normalizeApproved(applyApprovedEdits(base, own)) !== normalizeApproved(written)) {
      refuse(`${path}: applying the block does not produce the written bytes`);
    }
  }
  return text;
};

/**
 * One exact create block per target: a `### <path>` heading, the create directive on its own line, then
 * the content in a fence. Self-checked through extractCreateFileBlocks.
 * @param {{ path: string, written: string }[]} targets
 * @returns {string} note text
 */
export const approvedCreateBlocks = (targets) => {
  assertTargets(targets, ["written"]);
  const parts = [];
  for (const { path, written } of targets) {
    const body = toLf(written).replace(/\n+$/, "");
    if (!body.trim()) refuse(`${path}: a create block needs content`);
    assertEmbeddable(`${path} written`, body);
    parts.push([`### ${path}`, "", `${CREATE_DIRECTIVE} ${path}`, FENCE, body, FENCE].join("\n"));
  }
  const text = `${parts.join("\n\n")}\n`;
  const paths = targets.map((t) => t.path);
  const blocks = extractCreateFileBlocks(text, { declaredCreatePaths: paths });
  for (const { path, written } of targets) {
    if (!blocks.has(path)) refuse(`${path}: the parser read no create block for this target`);
    if (normalizeApproved(blocks.get(path)) !== normalizeApproved(written)) {
      refuse(`${path}: the create block does not hold the written bytes`);
    }
  }
  return text;
};
