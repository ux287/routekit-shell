/**
 * Handler-to-server.mjs static import parity, decided on a story's authored blocks
 * (backlog.fix.server-import-parity-refused-before-build).
 *
 * packages/mcp-rks/src/server.mjs mirrors every static import binding of the server handler modules
 * ("GV-TR14 and PL-TR15 have every handler binding mirrored here"), and the handler-family unit tests
 * fail when a mirror is missing. Given the files on disk and the story's own SEARCH/REPLACE edits,
 * this module reports every handler binding the story leaves unmirrored that was mirrored (or absent)
 * before. Drift already on disk is not the story's change and is not reported.
 *
 * Reads files under projectRoot; writes nothing. A read failure throws: it never yields a pass.
 */
import fs from "fs";
import path from "path";

export const SERVER_ENTRY_REL = "packages/mcp-rks/src/server.mjs";
export const HANDLERS_DIR_REL = "packages/mcp-rks/src/server/handlers";
export const SERVER_IMPORT_PARITY_CHECK = "server_import_parity";

// The statement forms the handler-family tests parse (importBindings), plus the namespace form.
const BINDING_RE = /^import\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\}|\*\s+as\s+([A-Za-z_$][\w$]*))\s*from\s*["']([^"']+)["'];/gm;
// Every static `import ... from "x"` statement (the tests' importSpecifiers form).
const SPECIFIER_RE = /^\s*import\s[^;]*?\sfrom\s+["']([^"']+)["']/gm;
const REL_PREFIX = "rel:";

export function parseStaticImportBindings(src) {
  const out = [];
  for (const m of String(src ?? "").matchAll(BINDING_RE)) {
    let names;
    if (m[1]) names = [{ imported: "default", local: m[1] }];
    else if (m[3]) names = [{ imported: "*", local: m[3] }];
    else {
      names = m[2].split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        const [imported, local] = s.split(/\s+as\s+/);
        return { imported, local: local ?? imported };
      });
    }
    out.push({ spec: m[4], names });
  }
  return out;
}

export function countStaticImportStatements(src) {
  return [...String(src ?? "").matchAll(SPECIFIER_RE)].length;
}

function specKey(spec, fromRel) {
  return spec.startsWith(".")
    ? REL_PREFIX + path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec))
    : spec;
}

function serverSpecFor(key) {
  if (!key.startsWith(REL_PREFIX)) return key;
  const rel = path.posix.relative(path.posix.dirname(SERVER_ENTRY_REL), key.slice(REL_PREFIX.length));
  return rel.startsWith("../") ? rel : `./${rel}`;
}

/** Handler bindings server.mjs does not import under the same imported and local name from the same file. */
export function unmetHandlerBindings(handlerSrc, handlerRel, serverSrc) {
  const mirrored = new Set();
  for (const b of parseStaticImportBindings(serverSrc)) {
    const key = specKey(b.spec, SERVER_ENTRY_REL);
    for (const n of b.names) mirrored.add(`${key}\u0000${n.imported} as ${n.local}`);
  }
  const unmet = [];
  for (const b of parseStaticImportBindings(handlerSrc)) {
    const key = specKey(b.spec, handlerRel);
    for (const n of b.names) {
      const id = `${key}\u0000${n.imported} as ${n.local}`;
      if (!mirrored.has(id)) unmet.push({ id, spec: b.spec, imported: n.imported, local: n.local, serverSpec: serverSpecFor(key) });
    }
  }
  return unmet;
}

/** Applies edits in order; each SEARCH must occur exactly once in the current text. */
export function applyAuthoredEdits(text, edits) {
  let out = String(text ?? "");
  for (const e of edits) {
    const first = e.search === "" ? -1 : out.indexOf(e.search);
    if (first === -1) return { ok: false, reason: "search_not_found", search: e.search };
    if (out.indexOf(e.search, first + 1) !== -1) return { ok: false, reason: "search_ambiguous", search: e.search };
    out = out.slice(0, first) + e.replace + out.slice(first + e.search.length);
  }
  return { ok: true, text: out };
}

const normRel = (p) => String(p).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
const isHandlerRel = (rel) =>
  rel.startsWith(`${HANDLERS_DIR_REL}/`) && rel.endsWith(".mjs") && !rel.slice(HANDLERS_DIR_REL.length + 1).includes("/");

const bindingText = (u) => {
  const clause = u.imported === "default" ? u.local
    : u.imported === "*" ? `* as ${u.local}`
    : u.imported === u.local ? `{ ${u.imported} }` : `{ ${u.imported} as ${u.local} }`;
  return { clause, from: u.spec, serverFrom: u.serverSpec };
};

function refusal(file, reason, message, suggestion) {
  return { check: SERVER_IMPORT_PARITY_CHECK, file, reason, message, suggestion };
}

function notApplicable(file, applied) {
  const first = JSON.stringify(String(applied.search ?? "").split("\n")[0]);
  return refusal(
    file,
    applied.reason,
    `Story's authored blocks for ${file} cannot be applied to the file on disk (${applied.reason}: SEARCH beginning ${first}), so server.mjs import parity cannot be decided.`,
    `Re-anchor the block on text copied verbatim from ${file} that occurs exactly once (rks_exhaustive_search), then re-run QA and ARCH.`
  );
}

/**
 * Story-level parity decision. `edits` are { file, search, replace } (extractExplicitEdits output);
 * `isWithheld(rel)` is true for a path the content egress policy refuses to open.
 */
export function checkServerImportParity({ projectRoot, edits, isWithheld = () => false }) {
  if (typeof projectRoot !== "string" || projectRoot === "") return [];
  const serverAbs = path.join(projectRoot, SERVER_ENTRY_REL);
  const handlersAbs = path.join(projectRoot, HANDLERS_DIR_REL);
  if (!fs.existsSync(serverAbs) || !fs.existsSync(handlersAbs)) return [];
  const byFile = new Map();
  for (const e of Array.isArray(edits) ? edits : []) {
    if (typeof e?.file !== "string" || typeof e?.search !== "string" || typeof e?.replace !== "string") continue;
    const rel = normRel(e.file);
    if (rel !== SERVER_ENTRY_REL && !isHandlerRel(rel)) continue;
    if (!byFile.has(rel)) byFile.set(rel, []);
    byFile.get(rel).push({ search: e.search, replace: e.replace });
  }
  if (byFile.size === 0) return [];
  const withheld = (rel) => refusal(
    rel,
    "content_withheld",
    `${rel} is a protected path rks does not open, so server.mjs import parity cannot be decided for this story.`,
    `Remove the protected file from the story's blocks, or have the user apply the change by hand outside the rail.`
  );
  if (isWithheld(SERVER_ENTRY_REL)) return [withheld(SERVER_ENTRY_REL)];
  const serverBefore = fs.readFileSync(serverAbs, "utf8");
  const serverAfter = applyAuthoredEdits(serverBefore, byFile.get(SERVER_ENTRY_REL) || []);
  if (!serverAfter.ok) return [notApplicable(SERVER_ENTRY_REL, serverAfter)];
  const serverEdited = byFile.has(SERVER_ENTRY_REL);
  const handlerRels = fs.readdirSync(handlersAbs)
    .filter((n) => n.endsWith(".mjs"))
    .sort()
    .map((n) => `${HANDLERS_DIR_REL}/${n}`)
    .filter((rel) => fs.statSync(path.join(projectRoot, rel)).isFile());
  const issues = [];
  for (const rel of handlerRels) {
    if (!serverEdited && !byFile.has(rel)) continue;
    if (isWithheld(rel)) { issues.push(withheld(rel)); continue; }
    const before = fs.readFileSync(path.join(projectRoot, rel), "utf8");
    const after = applyAuthoredEdits(before, byFile.get(rel) || []);
    if (!after.ok) { issues.push(notApplicable(rel, after)); continue; }
    const unparsedBefore = countStaticImportStatements(before) - parseStaticImportBindings(before).length;
    const unparsedAfter = countStaticImportStatements(after.text) - parseStaticImportBindings(after.text).length;
    if (unparsedAfter > unparsedBefore) {
      issues.push(refusal(
        rel,
        "import_form_unparsed",
        `Story's authored blocks give ${rel} a static import statement in a form the handler import contract does not read, so server.mjs import parity cannot be decided.`,
        `Write the import as \`import x from "m";\`, \`import { a, b as c } from "m";\` or \`import * as ns from "m";\`, mirrored in ${SERVER_ENTRY_REL}, then re-run QA and ARCH.`
      ));
    }
    const pre = new Set(unmetHandlerBindings(before, rel, serverBefore).map((u) => u.id));
    const missing = unmetHandlerBindings(after.text, rel, serverAfter.text).filter((u) => !pre.has(u.id));
    if (missing.length === 0) continue;
    const shown = missing.map(bindingText);
    issues.push({
      check: SERVER_IMPORT_PARITY_CHECK,
      file: rel,
      missing: missing.map(({ spec, imported, local, serverSpec }) => ({ spec, imported, local, serverSpec })),
      message: `Story's authored blocks leave ${rel} with static import binding(s) ${SERVER_ENTRY_REL} does not mirror: ${shown.map((s) => `${s.clause} from "${s.from}"`).join("; ")}. server.mjs mirrors every handler binding, and the handler-family import tests (GV-TR14, PL-TR15 and their siblings) fail on a missing mirror.`,
      suggestion: `Add a SEARCH/REPLACE block for ${SERVER_ENTRY_REL} that imports ${shown.map((s) => `${s.clause} from "${s.serverFrom}"`).join("; ")} under the same imported and local names, or remove the binding from ${rel}; then re-run QA and ARCH.`,
    });
  }
  return issues;
}
