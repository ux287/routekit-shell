// Static tests for the unit-tier heavy-module guard's opt-out list
// (backlog.fix.unit-tier-heavy-module-guard). The two heavy specifiers, the vi call prefix and
// every synthetic source below are built by CONCATENATION, as tests/unit/setup-infra.test.mjs
// builds its telemetry literals, so this file's own source holds no escape shape and no
// unclassified call shape, and the full unit-tier scan needs no self-exemption. No subprocess
// runs and no file is written: every read is a repo file read as text.
//
// The scan FAILS CLOSED. It classifies every mock, unmock, doMock, doUnmock and importActual
// call on vi, and every importOriginal call; whatever it cannot classify is a violation.
//   - First argument one plain string literal (no backslash, no newline, no `$` in a template
//     literal): classified by its value.
//   - First argument one identifier: classified by its value only when the file declares that
//     name exactly once, with const, never binds it again, and initialises it, followed by `;`,
//     to a path-built value: a plain string literal, fileURLToPath(import.meta.url) (the
//     scanned file's own path), path.join, path.resolve (first argument absolute) or
//     path.dirname (one argument) of path-built values, or another such identifier. path and
//     fileURLToPath count only when the file imports each exactly once, from node:path and
//     node:url, and never binds it again. Any occurrence of a name that the scan cannot prove
//     to be a read counts as a rebinding (a parameter, a destructured name, a second
//     declaration, an assignment), and the name is then unresolvable.
//   - Empty argument list: names nothing; classified.
//   - A value with a node_modules segment is classified only when it names a heavy package. A
//     built value is classified only when it, and its realpath, lie inside the repository root
//     with no node_modules segment and no heavy package word in its relative path.
//   - A call shape whose vi sits directly after a quote, and is followed by that same quote, or
//     by a plain literal naming no heavy package and no node_modules path that the same quote
//     then closes, is text that ends before the call's closing parenthesis: classified. A quoted
//     shape whose literal is followed by anything else is classified as code, so a complete call
//     at the start of a tagged template's text stays flagged.
//   - Anything else (an import() call, a concatenation, an interpolated template, a member or
//     call expression, an object, an unresolvable or loop-bound identifier): UNCLASSIFIED.
// A heavy package passed to unmock, doUnmock or importActual is an escape. Passed to mock or
// doMock it is an escape unless the second argument is a parameterless arrow factory: an
// options object, a parameter-taking factory, a function reference or no factory at all loads
// or spreads the real package. A parameterless arrow factory of a guarded package is a stub only
// when a walk from the call's argument list reaches the call's closing parenthesis (skipping
// quoted strings and comments, and meeting no backtick, no other `/` and no unterminated string
// or comment) and the factory's text up to it holds no import call, require call, createRequire,
// importActual, importMock or importOriginal: vitest runs a factory with the mock path on the
// callstack, so whatever the factory loads resolves to the real module (ARCH, story version 3,
// Item 2). An importOriginal call with an argument, and vi reached through
// `[` or `?.`, are unclassified. An unclassified form on a line whose first non-blank characters
// are `//` is ignored, because that line never executes; a heavy-package escape is flagged on
// every line, comment lines included. A listed file is exempt only for its lancedb escapes made
// through a scanned vi call.
//
// Stricter after ARCH round 3 (backlog.fix.unit-tier-heavy-module-guard, Items 1 and 2):
//   - importMock is a scanned call: it evaluates the original module, as importActual does.
//   - onnxruntime-node is a third guarded specifier, which the guard also stubs. Its escapes are
//     flagged in every file, listed files included.
//   - The literal rule: a literal holding a heavy package word that is not a guarded specifier,
//     and not a path into one, is unclassified. A literal starting with `.` is resolved against
//     the scanned file's directory, and one starting with `/` is taken as written; either must
//     then pass the built-value check above.
//   - Loaders other than vi: every require call, createRequire occurrence, dynamic import call
//     and static import or export-from clause (one that starts a line, or follows `;`, `}` or a
//     block comment's closing `/`) is classified. A guarded specifier is classified only in an
//     ESM import, where the guard's mock replaces it; in a require it is an escape, because a
//     setupFiles mock does not reach CommonJS. Any other path into a heavy package is an escape
//     in every loader. Any other value is classified by the literal rule, except in a require
//     or createRequire call, where only a Node builtin is classified (below).
//   - createRequire is classified only as an immediate call on import.meta.url, or on
//     fileURLToPath of it, whose result is called at once with a classified argument; as one
//     whole item of a brace list imported from node:module; or as text: directly before a quote,
//     before a backslash, or followed by a space and a word other than as, in, instanceof or of.
//     Any other occurrence is unclassified; one directly after a quote is classified as code.
//   - A require or createRequire call is classified only when its argument is empty, is quoted
//     call text, or is (as one plain literal or a resolvable const) a Node builtin that
//     isBuiltin from node:module accepts. require loads the whole module graph through Node's
//     own loader, outside vitest's mocker, so a relative path, a built path or a bare package
//     there is unclassified (ARCH, story version 3, Item 1). A dynamic import whose argument is
//     neither one plain literal nor a resolvable const is not flagged unless its head is a
//     literal naming a heavy package word or a node_modules path (a named residual limit).
//   - vitest may be imported only through one brace list of named imports. A namespace,
//     default or side-effect import, an export-from, a dynamic import and a require of vitest are
//     unclassified.
//   - The vitest helper object as a value: every whole-word occurrence of its name must be
//     followed by `.`, `[` or `?.`, be one whole item of a vitest import brace list, or be text as
//     above; one preceded by `.` is flagged. A scanned member of it that is read, stored, passed or
//     used as a template tag instead of called is unclassified.
//   - The full scan reads every unit-tier test file, tests/setup.mjs, every module under
//     tests/_helpers and tests/helpers, every non-test module under tests/unit, and every module
//     under tests/ that a scanned file reaches through a relative or path-built literal.
//
// Inert text (second amendment after the ARCH story-version-3 review): an unclassified form is not
// flagged when a typescript parse of the whole file proves that it starts in a comment, or in the
// text of a string literal, of an untagged template literal outside every substitution, or of a
// regex literal, in a file whose code holds no evaluator handle, and its rest of line names no
// heavy package word and no node_modules. A substitution, a tagged template, a file holding an
// evaluator handle, a file that does not parse and a file that is not JavaScript keep every form
// flagged; escapes are never dropped.
//
// Stricter after the ARCH story-version-4 review (backlog.fix.unit-tier-heavy-module-guard, Items 1
// and 2):
//   - A form is dropped only when its whole matched shape lies in comment or inert text: every line
//     it touches is a `//` line, or it lies in comment and inert literal ranges joined only by
//     whitespace. The shape runs from its start through its opening parenthesis (a createRequire
//     value or the vitest helper word: the word; a static import or export-from: its specifier).
//     A loader name in a comment whose parenthesis is code is flagged.
//   - typescript's parse of every scanned file also cross-checks the code. Every call or new
//     expression whose callee is require, createRequire, importOriginal, the import keyword or a
//     scanned member of the vitest helper object must start where a scanned shape matched; every
//     tagged template with such a tag (other than a scanned member, flagged as a member value) is
//     flagged; and require may be used only as a callee, a property name, under typeof, or as
//     require.cache or require.resolve.
//   - A loader literal with a URL scheme other than node: (data:, file:, http:, https: or any other)
//     is unclassified in every loader and is an evaluator handle: vite-node hands such a specifier
//     to Node's own loader.
//   - A filesystem write name is an evaluator handle when the file's code also reaches a loader (a
//     dynamic import call, or a require, createRequire, importActual or importMock name): text the
//     file writes can then be loaded. So is a getBuiltinModule call whose argument is not one plain
//     literal or names an evaluator module.
//
// After the off-rail build of 7fa027e9 (backlog.fix.unit-tier-heavy-module-guard):
//   - Quote text is narrower: a loader or vi call shape directly after a quote is text only when
//     the quoted text ends before the call's closing parenthesis, and createRequire directly after
//     a quote is no longer text. Both only add flags.
//   - A static import or export-from clause is not flagged when typescript's clean parse puts its
//     whole shape inside the text of one regular-expression literal and the clause, which holds no
//     quote and no parenthesis, holds no slash and a backslash not followed by u. A regex literal's
//     pattern reaches run time only verbatim, and outside a string, template, regex or comment a
//     backslash is valid only as a u identifier escape, so that text is a syntax error wherever it
//     runs: in this file, written to disk or evaluated. Its escapes are still recorded, and a
//     clause whose rest of line names a heavy package word or node_modules stays flagged.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBuiltin } from "node:module";
import ts from "typescript";
import { UNIT_TIER_HEAVY_MODULE_OPT_OUTS } from "../_helpers/unit-heavy-module-guard.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = "tests/unit/unit-tier-heavy-module-opt-outs.test.mjs";
const LANCE = "@lancedb" + "/lancedb";
const XENOVA = "@xenova" + "/transformers";
const ONNX = "onnx" + "runtime-node";
const HEAVY = [XENOVA, LANCE, ONNX];
const VI = "v" + "i.";
const IO = "import" + "Original";
// Name tokens for the shapes scanned after ARCH round 3, concatenated for the same reason.
const V = "v" + "i";
const IMP = "im" + "port";
const REQ = "re" + "quire";
const CR = "create" + "Require";
const VITEST = "vitest";
const GUARD = "tests/_helpers/unit-heavy-module-guard.mjs";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const q = (s) => JSON.stringify(s);

// The scanned call shapes. Each is a regex literal whose own text matches no call shape.
const CALL_RE = /\bvi\s*\.\s*(mock|unmock|doMock|doUnmock|importActual|importMock)\s*\(/g;
const IO_RE = /\bimportOriginal\s*\(/g;
const VI_ACCESS_RE = /\bvi\s*(?:\[|\?\.)/g;
// One plain string literal: no backslash, no newline, and in a template literal no `$` at all.
const LIT = /\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n$]*)`)/;
const LITERAL_HEAD = new RegExp("^" + LIT.source);
const LITERAL_ARG = new RegExp("^" + LIT.source + "\\s*([,)])");
const IDENT_ARG = /^\s*([A-Za-z_$][\w$]*)\s*([,)])/;
const EMPTY_ARG = /^\s*\)/;
const STUB_FACTORY = /^\s*(?:async\s*)?\(\s*\)\s*=>/;
const QUOTES = "\"'`";
// The two imports a path-built value needs, each matched as one whole line.
const PATH_IMPORT = /^import\s+path\s+from\s+(["'])(?:node:)?path\1\s*;?[ \t]*$/gm;
const URL_IMPORT = /^import\s*\{\s*fileURLToPath\s*\}\s*from\s*(["'])(?:node:)?url\1\s*;?[ \t]*$/gm;
// Words that never name the callee of a plain call: a name in the parentheses after one of
// them is a binding, not an argument.
const NOT_A_CALL = new Set([
  "async", "await", "case", "catch", "class", "const", "delete", "do", "else", "export", "for",
  "function", "if", "import", "in", "instanceof", "let", "new", "of", "return", "super", "switch",
  "throw", "typeof", "var", "void", "while", "with", "yield",
]);
const HEAVY_WORDS = /lancedb|xenova|transformers|onnxruntime/i;
const MAX_DEPTH = 8;
// A URL scheme other than node: (ARCH, story version 4, Item 2). vite-node hands such a specifier
// to Node's own loader, so the text it carries runs outside the scan and outside vitest's mocker.
// Two or more characters before the colon, so a drive letter is not taken for a scheme.
const URL_SCHEME = /^[A-Za-z][A-Za-z\d+.-]+:/;
const schemeLoad = (value) => typeof value === "string" && URL_SCHEME.test(value) && !value.startsWith("node:");

const literalValue = (m) => m[1] ?? m[2] ?? m[3];
const heavyIn = (value) => {
  const slashed = value.split("\\").join("/");
  return HEAVY.find((spec) => slashed.includes(spec));
};
const hasNodeModules = (value) => value.split(/[\\/]/).includes("node_modules");
const lineNo = (src, index) => src.slice(0, index).split("\n").length;
function isLineComment(src, index) {
  const start = src.lastIndexOf("\n", index - 1) + 1;
  return /^[ \t]*\/\//.test(src.slice(start));
}

// True when every line that [index, end) touches is a `//` line, so the whole matched shape is
// comment text. A name on a `//` line whose parenthesis is on a code line is not (ARCH, story
// version 4, Item 1).
function onLineComments(src, index, end) {
  for (let at = index; ; ) {
    if (!isLineComment(src, at)) return false;
    const nl = src.indexOf("\n", at);
    if (nl === -1 || nl + 1 >= end) return true;
    at = nl + 1;
  }
}

// True when `name` may be bound again anywhere outside [start, end). FAIL-CLOSED: a whole-word
// occurrence is a read only when it is followed by `.`, `?.` or `:`, or is the argument of a
// `.member(` call, of `import(`, or of a plain call whose line ends with `);` and holds no `=>`
// and no `)` followed by `{`. An assignment, `++` or `--`, a declaring keyword, `...` or
// `catch (` before it, or any other `(`, `,`, `[`, `{` or `:` before it, is a rebinding.
function rebound(src, name, start, end) {
  const word = new RegExp("(?<![\\w$.])" + escapeRe(name) + "(?![\\w$])", "g");
  for (const m of src.matchAll(word)) {
    if (m.index >= start && m.index < end) continue;
    const before = src.slice(Math.max(0, m.index - 200), m.index);
    const after = src.slice(m.index + name.length, m.index + name.length + 400);
    if (/^\s*(?:\+\+|--|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*\/%&|^])?=(?!=))/.test(after)) return true;
    if (/(?:(?<![\w$.])(?:(?:const|let|var|class|import|as)\s+|function[\s*]+)|\.\.\.\s*|\bcatch\s*\(\s*|\+\+\s*|--\s*)$/.test(before)) return true;
    if (/^\s*(?:\?\.|\.|:)/.test(after)) continue;
    if (/[,[{:]\s*$/.test(before)) return true;
    const open = /\(\s*$/.exec(before);
    if (!open) continue;
    const callee = before.slice(0, open.index);
    if (/\.\s*[A-Za-z_$][\w$]*\s*$/.test(callee)) continue;
    if (/(?<![\w$.])import\s*$/.test(callee)) continue;
    const plain = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*$/.exec(callee);
    const line = after.split("\n")[0];
    if (plain && !NOT_A_CALL.has(plain[1]) && /\);[ \t]*$/.test(line) && !line.includes("=>") && !/\)\s*\{/.test(line)) continue;
    return true;
  }
  return false;
}

// True when the file imports `name` with `re` exactly once and never binds it again.
function importBound(src, re, name) {
  const found = [...src.matchAll(re)];
  if (found.length !== 1) return false;
  return !rebound(src, name, found[0].index, found[0].index + found[0][0].length);
}
const pathBound = (ctx) => (ctx.pathBound ??= importBound(ctx.src, PATH_IMPORT, "path"));
const urlBound = (ctx) => (ctx.urlBound ??= importBound(ctx.src, URL_IMPORT, "fileURLToPath"));

// Per-scan state: the source, the scanned file's own absolute path, the two import checks
// (computed on first use), the memo of resolved identifiers, the filesystem view used for
// realpath checks (injectable, so a symlink can be tested without writing one) and the relative or
// built paths the file loads.
function scanContext(src, relPath, fsView = fs) {
  return {
    src,
    selfAbs: path.join(REPO_ROOT, relPath),
    pathBound: undefined,
    urlBound: undefined,
    memo: new Map(),
    fsView,
    loads: [],
    relPath,
    inert: undefined,
    tree: undefined,
    regexes: undefined,
  };
}

// Evaluates the path-built expression at the head of `text`: { value, built, rest } or null.
function evalExpr(ctx, text, depth) {
  if (depth > MAX_DEPTH) return null;
  const lit = LITERAL_HEAD.exec(text);
  if (lit) return { value: literalValue(lit), built: false, rest: text.slice(lit[0].length) };
  const own = /^\s*fileURLToPath\s*\(\s*import\s*\.\s*meta\s*\.\s*url\s*\)/.exec(text);
  if (own) return urlBound(ctx) ? { value: ctx.selfAbs, built: true, rest: text.slice(own[0].length) } : null;
  const call = /^\s*path\s*\.\s*(join|resolve|dirname)\s*\(/.exec(text);
  if (call) {
    if (!pathBound(ctx)) return null;
    const args = [];
    let rest = text.slice(call[0].length);
    for (;;) {
      const arg = evalExpr(ctx, rest, depth + 1);
      if (!arg) return null;
      args.push(arg.value);
      const sep = /^\s*([,)])/.exec(arg.rest);
      if (!sep) return null;
      rest = arg.rest.slice(sep[0].length);
      if (sep[1] === ")") break;
    }
    if (call[1] === "dirname" && args.length !== 1) return null;
    if (call[1] === "resolve" && !path.isAbsolute(args[0])) return null;
    return { value: path[call[1]](...args), built: true, rest };
  }
  const id = /^\s*([A-Za-z_$][\w$]*)/.exec(text);
  if (!id || id[1] === "path" || id[1] === "fileURLToPath" || NOT_A_CALL.has(id[1])) return null;
  const bound = constValue(ctx, id[1], depth + 1);
  return bound ? { value: bound.value, built: bound.built, rest: text.slice(id[0].length) } : null;
}

// The path-built value of `name` when the file declares it exactly once, with const, never
// binds it again, and initialises it to a path-built expression followed by `;`. Otherwise
// null: the identifier is unresolvable. A cycle resolves to null.
function constValue(ctx, name, depth) {
  if (depth > MAX_DEPTH) return null;
  if (ctx.memo.has(name)) return ctx.memo.get(name);
  ctx.memo.set(name, null);
  const decl = new RegExp("(?<![\\w$.])(?:(?:const|let|var|class)\\s+|function[\\s*]+)" + escapeRe(name) + "(?![\\w$])", "g");
  const decls = [...ctx.src.matchAll(decl)];
  let result = null;
  if (decls.length === 1 && decls[0][0].startsWith("const")) {
    const start = decls[0].index;
    const end = start + decls[0][0].length;
    const init = /^\s*=(?!=)/.exec(ctx.src.slice(end));
    const value = init ? evalExpr(ctx, ctx.src.slice(end + init[0].length), depth + 1) : null;
    if (value && /^\s*;/.test(value.rest) && !rebound(ctx.src, name, start, end)) {
      result = { value: value.value, built: value.built };
    }
  }
  ctx.memo.set(name, result);
  return result;
}

// True when a resolved value names no heavy package by path. A value with a node_modules
// segment fails. A built value must be absolute and lie, as written and as its realpath,
// inside the repository root with no node_modules segment and no heavy package word in its
// repository-relative path.
function safeValue(value, built, fsView = fs) {
  if (hasNodeModules(value)) return false;
  if (!built) return true;
  const inside = (abs, root) => {
    const rel = path.relative(root, abs);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && !hasNodeModules(rel) && !HEAVY_WORDS.test(rel);
  };
  if (!path.isAbsolute(value) || !inside(value, REPO_ROOT)) return false;
  return !fsView.existsSync(value) || inside(fsView.realpathSync(value), fs.realpathSync(REPO_ROOT));
}

// True when the call shape at `index` is quoted text that ends before the call's closing
// parenthesis: the shape sits directly after a quote, and is followed by that same quote, or by a
// plain literal that names no heavy package word and no node_modules path and that the same quote
// then closes. Quoted text that holds a complete call (the literal followed by anything else, as
// at the start of a tagged template's text) is not quote text: it is classified as code, and only
// the inert-text rule may then drop it.
function quotedCallText(src, index, rest, head) {
  if (index === 0 || !QUOTES.includes(src[index - 1])) return false;
  if (rest.replace(/^[ \t]*/, "").startsWith(src[index - 1])) return true;
  if (!head) return false;
  if (!rest.slice(head[0].length).replace(/^[ \t]*/, "").startsWith(src[index - 1])) return false;
  const value = literalValue(head);
  return !heavyIn(value) && !hasNodeModules(value) && !HEAVY_WORDS.test(value);
}

// The loaders a guarded-package mock factory may not hold. Built from the name tokens, so this
// statement's own text matches none of them.
const FACTORY_LOADER = new RegExp(
  IMP + "\\s*\\(|" + REQ + "\\s*\\(|" + CR + "|" + IMP + "(?:Actual|Mock)|" + IO,
);

// The index of the `)` that closes the call whose argument list starts at `from`, or -1. The walk
// skips single- and double-quoted strings and line and block comments. It fails closed: a
// backtick (a template literal can hold code), a `/` that opens no comment (a regex literal or a
// division, either of which can hide a parenthesis), an unterminated string or comment, or no
// closing `)` gives -1.
function callEnd(src, from) {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      if (src[j] !== c) return -1;
      i = j;
    } else if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      if (nl === -1) return -1;
      i = nl;
    } else if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close === -1) return -1;
      i = close + 1;
    } else if (c === "/" || c === "`") {
      return -1;
    } else if (c === "(") {
      depth += 1;
    } else if (c === ")") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

// True when a guarded-package mock factory starting at `start` is inert: the walk from the call's
// argument list (`argsStart`) reaches the call's closing parenthesis, and the factory's text up to
// it holds no loader. vitest runs a manual factory with the mock path on the callstack, so a
// module the factory loads, the guarded package included, resolves to the real module.
function inertFactory(src, argsStart, start) {
  const end = callEnd(src, argsStart);
  return end !== -1 && end >= start && !FACTORY_LOADER.test(src.slice(start, end));
}

// ---- Inert text (second amendment after the ARCH story-version-3 review). An unclassified form is
// dropped only when a typescript parse of the whole file proves that it starts in a comment, or in
// the text of a string literal, of an untagged template literal outside every substitution, or of a
// regex literal, in a file whose code holds no evaluator handle. A file whose name does not end
// .mjs, .js or .cjs, or that typescript's public syntax check does not prove clean, has no inert
// text. A form whose rest of line holds a heavy package word or a
// node_modules segment is never dropped, and escapes never pass through this path.
const JS_FILE = /\.(?:mjs|cjs|js)$/;
const EVAL_NAMES = new Set([
  "eval", "Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction", "constructor", "Worker", "SharedWorker",
]);
const EVAL_MODULES = new Set(["vm", "worker_threads", "child_process", "module", "inspector", "repl", "cluster", "wasi"]);
const TEXT_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
]);
const plainLiteral = (n) => n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));
const evalModule = (n) => plainLiteral(n) && EVAL_MODULES.has(n.text.replace(/^node:/, ""));

// True when `fn` is a mock factory that only spreads its one parameter's awaited call into the
// object it returns, as `async (p) => ({ ...(await p()), ... })` with `p` used nowhere else. The
// original module's members then reach the mock namespace and no code in the file.
function spreadOnlyFactory(fn) {
  if (!ts.isArrowFunction(fn) || fn.parameters.length !== 1) return false;
  const param = fn.parameters[0];
  if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return false;
  if (!ts.isParenthesizedExpression(fn.body) || !ts.isObjectLiteralExpression(fn.body.expression)) return false;
  const name = param.name.text;
  let spreads = 0;
  for (const prop of fn.body.expression.properties) {
    if (!ts.isSpreadAssignment(prop) || !ts.isParenthesizedExpression(prop.expression)) continue;
    const inner = prop.expression.expression;
    if (
      ts.isAwaitExpression(inner) &&
      ts.isCallExpression(inner.expression) &&
      inner.expression.arguments.length === 0 &&
      ts.isIdentifier(inner.expression.expression) &&
      inner.expression.expression.text === name
    ) {
      spreads += 1;
    }
  }
  let uses = 0;
  const count = (n) => {
    if (ts.isIdentifier(n) && n.text === name) uses += 1;
    ts.forEachChild(n, count);
  };
  count(fn.body);
  return spreads > 0 && uses === spreads;
}

// The filesystem names through which a file can write text that a loader then runs (ARCH, story
// version 4, Item 2): the fs write, append, copy, cp, rename, link, symlink and write-stream calls,
// and open, which yields a descriptor or handle to write through. Matched as identifiers anywhere in
// the code, member and destructured names included, so a renamed or destructured binding is seen.
const WRITE_NAMES = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "write", "writeSync", "writev", "writevSync",
  "copyFile", "copyFileSync", "cp", "cpSync", "rename", "renameSync", "link", "linkSync", "symlink", "symlinkSync",
  "createWriteStream", "open", "openSync",
]);
// The names through which a file's code reaches a loader that can run a file it wrote. A dynamic
// import call is matched by its keyword.
const LOADER_NAMES = new Set([REQ, CR, "importActual", "importMock"]);
const schemeLiteral = (n) => plainLiteral(n) && schemeLoad(n.text);
const callsName = (callee, name) =>
  (ts.isIdentifier(callee) && callee.text === name) || (ts.isPropertyAccessExpression(callee) && callee.name.text === name);

// True when the file's code holds a handle through which text could run as code: an evaluator
// identifier; a load of an evaluator module by a static import, an export-from, a dynamic import,
// a require (one made by createRequire included), an importActual or an importMock; a mock or
// doMock of one whose factory takes a parameter and is not spread-only; a dynamic import or require
// whose first argument is not one plain literal; a loader literal with a URL scheme other than
// node:; a getBuiltinModule call whose argument is not one plain literal or names an evaluator
// module; or a filesystem write name in a file whose code also reaches a loader (ARCH, story
// version 4, Item 2).
function holdsEvaluator(sf) {
  let found = false;
  let writes = false;
  let loads = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      if (EVAL_NAMES.has(n.text)) found = true;
      if (WRITE_NAMES.has(n.text)) writes = true;
      if (LOADER_NAMES.has(n.text)) loads = true;
    } else if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (evalModule(n.moduleSpecifier) || schemeLiteral(n.moduleSpecifier)) found = true;
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const first = n.arguments[0];
      const member =
        ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === V
          ? callee.name.text
          : null;
      const madeRequire = ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === CR;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) loads = true;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === REQ) ||
        madeRequire ||
        callsName(callee, "getBuiltinModule")
      ) {
        if (!plainLiteral(first) || evalModule(first) || schemeLiteral(first)) found = true;
      } else if (member !== null && VI_KINDS.has(member) && schemeLiteral(first)) {
        found = true;
      } else if ((member === "importActual" || member === "importMock") && evalModule(first)) {
        found = true;
      } else if ((member === "mock" || member === "doMock") && evalModule(first)) {
        const factory = n.arguments[1];
        const closed =
          factory === undefined ||
          ((ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) && factory.parameters.length === 0) ||
          spreadOnlyFactory(factory);
        if (!closed) found = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found || (writes && loads);
}

// Compiler options for the syntax check: JavaScript admitted, no default library, no module or
// type-directive resolution, so the program holds the one scanned file and nothing else.
const SYNTAX_OPTIONS = { allowJs: true, noLib: true, noResolve: true, types: [] };

// True only when typescript's public, typed Program API proves that `sf`, the parse of `src` under
// `name`, holds no syntactic diagnostic. The host serves `sf` for `name` and nothing else, and only
// Program.getSyntacticDiagnostics is read: options, global, semantic and declaration diagnostics
// are separate methods and are not consulted. FAIL-CLOSED: a thrown error, a program that does not
// hold `sf` itself, a result that is not an array, or any diagnostic gives false.
function parsesCleanly(sf, name, src) {
  try {
    const host = {
      getSourceFile: (fileName) => (fileName === name ? sf : undefined),
      getDefaultLibFileName: () => "lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => REPO_ROOT,
      getCanonicalFileName: (fileName) => fileName,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (fileName) => fileName === name,
      readFile: (fileName) => (fileName === name ? src : undefined),
    };
    const program = ts.createProgram([name], SYNTAX_OPTIONS, host);
    if (program.getSourceFile(name) !== sf) return false;
    const diagnostics = program.getSyntacticDiagnostics(sf);
    return Array.isArray(diagnostics) && diagnostics.length === 0;
  } catch {
    return false;
  }
}

// The [start, end) ranges of inert text in ctx.src, or null when the file has none. Comments are
// the leading and trailing comment ranges of every node the walk visits; literal text counts only
// when the file holds no evaluator handle, and never for a tagged template's own text.
function inertRanges(ctx) {
  if (ctx.inert !== undefined) return ctx.inert;
  ctx.inert = null;
  if (!JS_FILE.test(ctx.relPath)) return null;
  const sf = syntaxTree(ctx);
  if (!parsesCleanly(sf, ctx.relPath, ctx.src)) return null;
  const literals = !holdsEvaluator(sf);
  const ranges = [];
  const comments = (list) => {
    for (const c of list ?? []) ranges.push([c.pos, c.end]);
  };
  const visit = (n, tagged = false) => {
    comments(ts.getLeadingCommentRanges(ctx.src, n.pos));
    comments(ts.getTrailingCommentRanges(ctx.src, n.end));
    if (literals && !tagged && TEXT_KINDS.has(n.kind)) ranges.push([n.getStart(sf), n.end]);
    if (ts.isTaggedTemplateExpression(n)) {
      visit(n.tag);
      const t = n.template;
      if (ts.isTemplateExpression(t)) {
        visit(t.head, true);
        for (const span of t.templateSpans) {
          visit(span.expression);
          visit(span.literal, true);
        }
      } else {
        visit(t, true);
      }
      return;
    }
    ts.forEachChild(n, (child) => {
      visit(child);
    });
  };
  visit(sf);
  visit(sf.endOfFileToken);
  ctx.inert = ranges;
  return ranges;
}

// True when the unclassified form [index, end) lies wholly in inert text, as inert ranges joined
// only by whitespace, and neither the shape nor the rest of its last line names a heavy package word
// or a node_modules segment. A form whose name is inert while its parenthesis is code is not inert
// (ARCH, story version 4, Item 1).
function inertAt(ctx, index, end) {
  const lineEnd = ctx.src.indexOf("\n", Math.max(index, end - 1));
  const rest = ctx.src.slice(index, lineEnd === -1 ? ctx.src.length : lineEnd);
  if (HEAVY_WORDS.test(rest) || rest.includes("node_modules")) return false;
  const ranges = inertRanges(ctx);
  if (ranges === null) return false;
  let at = index;
  while (at < end) {
    const range = ranges.find(([start, stop]) => at >= start && at < stop);
    if (range) at = range[1];
    else if (at > index && /\s/.test(ctx.src[at])) at += 1;
    else return false;
  }
  return true;
}

// The [start, end) ranges of every regular-expression literal in ctx.src, from typescript's parse,
// or [] when the file is not JavaScript or its parse is not clean.
function regexRanges(ctx) {
  if (ctx.regexes !== undefined) return ctx.regexes;
  ctx.regexes = [];
  if (!JS_FILE.test(ctx.relPath)) return ctx.regexes;
  const sf = syntaxTree(ctx);
  if (!parsesCleanly(sf, ctx.relPath, ctx.src)) return ctx.regexes;
  const visit = (n) => {
    if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) ctx.regexes.push([n.getStart(sf), n.end]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return ctx.regexes;
}

// True when the static import or export-from clause `clause`, whose shape is [index, end), provably
// cannot run as a declaration (after the off-rail build of 7fa027e9): the whole shape lies inside one
// regular-expression literal, whose pattern reaches run time only verbatim, and the clause holds no
// slash and a backslash not followed by u. Outside a string, template, regex or comment a backslash
// is valid JavaScript only as a u identifier escape. The clause holds no quote, backtick or
// parenthesis (STATIC_IMPORT_RE) and, with no slash, opens no comment or regex, so the text is a
// syntax error wherever it runs. A clause whose rest of line names a heavy package word or
// node_modules is never dropped, and escapes never pass through this path.
function deadClause(ctx, index, end, clause) {
  if (clause.includes("/") || !/\\(?!u)/.test(clause)) return false;
  const lineEnd = ctx.src.indexOf("\n", Math.max(index, end - 1));
  const rest = ctx.src.slice(index, lineEnd === -1 ? ctx.src.length : lineEnd);
  if (HEAVY_WORDS.test(rest) || rest.includes("node_modules")) return false;
  return regexRanges(ctx).some(([start, stop]) => index > start && end < stop);
}

// typescript's parse of ctx.src, memoised per scan. The script kind follows the file name: TS for
// .ts, .mts and .cts, TSX for .tsx, JSX for .jsx, JS otherwise.
function syntaxTree(ctx) {
  if (ctx.tree === undefined) {
    const name = ctx.relPath;
    let kind = ts.ScriptKind.JS;
    if (/\.[mc]?ts$/.test(name)) kind = ts.ScriptKind.TS;
    else if (/\.tsx$/.test(name)) kind = ts.ScriptKind.TSX;
    else if (/\.jsx$/.test(name)) kind = ts.ScriptKind.JSX;
    ctx.tree = ts.createSourceFile(name, ctx.src, ts.ScriptTarget.Latest, true, kind);
  }
  return ctx.tree;
}

// The name of a callee the loader cross-check covers, or null: require, createRequire,
// importOriginal, the import keyword, or a scanned member of the vitest helper object. Parentheses
// around the callee are looked through.
function checkedCallee(callee) {
  let c = callee;
  while (ts.isParenthesizedExpression(c)) c = c.expression;
  if (c.kind === ts.SyntaxKind.ImportKeyword) return IMP;
  if (ts.isIdentifier(c) && (c.text === REQ || c.text === CR || c.text === IO)) return c.text;
  if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === V && VI_KINDS.has(c.name.text)) {
    return V + "." + c.name.text;
  }
  return null;
}

// True when the identifier `n`, named require, is used as a callee, a property name, under typeof,
// or as the object of .cache or .resolve. Any other use hands Node's loader to other code as a value.
function requireUse(n) {
  const p = n.parent;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === n) return true;
  if (ts.isPropertyAccessExpression(p)) {
    return p.name === n || p.name.text === "cache" || p.name.text === "resolve";
  }
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n) return true;
  if (ts.isBindingElement(p) && p.propertyName === n) return true;
  return ts.isTypeOfExpression(p);
}

// Loader uses the scanned shapes miss (ARCH, story version 4, Item 1): a call or new expression whose
// checked callee does not start where a scanned shape matched (a comment between the name and its
// parenthesis, a parenthesised callee or an optional call defeats every shape), a tagged template
// with a checked tag other than a scanned vitest member, and require used as a value. The walk uses
// typescript's parse whatever its syntax diagnostics, so it can only add flags. Memoised by path and
// text, because the full scan reads each file more than once.
const UNSCANNED = new Map();
function unscannedCalls(ctx) {
  const key = ctx.relPath + "\0" + ctx.src;
  if (UNSCANNED.has(key)) return UNSCANNED.get(key);
  const sf = syntaxTree(ctx);
  const starts = new Set();
  for (const re of [CALL_RE, IO_RE, REQUIRE_RE, DYNAMIC_IMPORT_RE, CREATE_REQUIRE_RE]) {
    for (const m of ctx.src.matchAll(re)) starts.add(m.index);
  }
  const out = [];
  const report = (node, kind) => out.push({ kind, line: lineNo(ctx.src, node.getStart(sf)) });
  const visit = (n) => {
    const tagged = ts.isTaggedTemplateExpression(n);
    const callee = ts.isCallExpression(n) || ts.isNewExpression(n) ? n.expression : tagged ? n.tag : null;
    const name = callee ? checkedCallee(callee) : null;
    if (name !== null && (tagged ? !name.startsWith(V + ".") : !starts.has(callee.getStart(sf)))) {
      report(callee, name + " call the scanned shapes miss");
    }
    if (ts.isIdentifier(n) && n.text === REQ && !requireUse(n)) report(n, REQ + " value");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  UNSCANNED.set(key, out);
  return out;
}

// Classifies every scanned call in src. escapes: heavy-package escapes, flagged on every line.
// unclassified: forms the scan cannot classify, flagged unless their whole matched shape is comment
// or inert text, and the loader uses the scanned shapes miss (unscannedCalls).
function scan(src, relPath = UNLISTED, fsView = fs) {
  const ctx = scanContext(src, relPath, fsView);
  const escapes = [];
  const unclassified = [];
  // end: the index just past the matched shape. A form is dropped only when its whole shape is
  // comment or inert text (ARCH, story version 4, Item 1); without an end, the rest of the file is
  // taken as its shape.
  const flag = (index, kind, end) => {
    const stop = end > index ? end : src.length;
    if (!onLineComments(src, index, stop) && !inertAt(ctx, index, stop)) unclassified.push({ kind, line: lineNo(src, index) });
  };
  for (const m of src.matchAll(CALL_RE)) {
    const kind = m[1];
    const rest = src.slice(m.index + m[0].length);
    if (EMPTY_ARG.test(rest)) continue;
    let resolved = null;
    let tail = null;
    const lit = LITERAL_ARG.exec(rest);
    if (lit) {
      resolved = { value: literalValue(lit), built: false };
      tail = { term: lit[4], after: rest.slice(lit[0].length) };
    } else {
      const id = IDENT_ARG.exec(rest);
      const bound = id ? constValue(ctx, id[1], 0) : null;
      if (bound !== null) {
        resolved = bound;
        tail = { term: id[2], after: rest.slice(id[0].length) };
      }
    }
    if (resolved === null) {
      const head = LITERAL_HEAD.exec(rest);
      const spec = head ? heavyIn(literalValue(head)) : undefined;
      if (spec) escapes.push({ kind, spec, line: lineNo(src, m.index) });
      else if (!quotedCallText(src, m.index, rest, head)) flag(m.index, kind + " call", m.index + m[0].length);
      continue;
    }
    const spec = heavyIn(resolved.value);
    if (!spec) {
      if (valueProblem(ctx, resolved.value, resolved.built)) flag(m.index, kind + " call", m.index + m[0].length);
      else if (LOADING_KINDS.has(kind)) noteLoad(ctx, resolved.value, resolved.built);
      continue;
    }
    const isMock = kind === "mock" || kind === "doMock";
    if (isMock && tail.term === "," && STUB_FACTORY.test(tail.after)) {
      const argsStart = m.index + m[0].length;
      if (inertFactory(src, argsStart, argsStart + rest.length - tail.after.length)) continue;
    }
    escapes.push({ kind, spec, line: lineNo(src, m.index) });
  }
  for (const m of src.matchAll(IO_RE)) {
    if (!EMPTY_ARG.test(src.slice(m.index + m[0].length))) flag(m.index, IO + " call", m.index + m[0].length);
  }
  for (const m of src.matchAll(VI_ACCESS_RE)) flag(m.index, "vi member access", m.index + m[0].length);
  scanLoaders(ctx, flag, escapes);
  scanViValues(ctx, flag);
  unclassified.push(...unscannedCalls(ctx));
  return { escapes, unclassified, loads: ctx.loads };
}

// The call kinds of every escape of `spec` in `src`, scanned as the file at `relPath`.
function escapesOf(src, spec, relPath = UNLISTED) {
  return scan(src, relPath).escapes.filter((e) => e.spec === spec).map((e) => e.kind);
}

// A listed file is exempt only for its lancedb escapes made through a scanned vi call; every
// other escape and every unclassified form is a violation in any file.
function violationsFor(relPath, src, fsView = fs) {
  const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS.includes(relPath);
  const { escapes, unclassified } = scan(src, relPath, fsView);
  return [
    ...escapes
      .filter((e) => !(listed && e.spec === LANCE && VI_KINDS.has(e.kind)))
      .map((e) => `${relPath}: ${e.kind} of ${e.spec}`),
    ...unclassified.map((u) => `${relPath}:${u.line}: unclassified ${u.kind}`),
  ];
}

// Every file the unit tier include globs match: tests/unit/**/*.test.*, tests/unit/**/*.spec.*,
// tests/*.test.*, tests/*.spec.*. Nothing is exempted, this file included.
function unitTierFiles() {
  const isTestFile = (name) => /\.(?:test|spec)\./.test(name);
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && isTestFile(ent.name)) out.push(abs);
    }
  };
  walk(path.join(REPO_ROOT, "tests", "unit"));
  for (const ent of fs.readdirSync(path.join(REPO_ROOT, "tests"), { withFileTypes: true })) {
    if (ent.isFile() && isTestFile(ent.name)) out.push(path.join(REPO_ROOT, "tests", ent.name));
  }
  return out.map((abs) => path.relative(REPO_ROOT, abs).split(path.sep).join("/")).sort();
}

// ---- After ARCH round 3: loaders other than vi, the literal rule, the vitest helper object as a
// value, and the scanned file set. Every regex below is built from the name tokens, so its own
// text matches no shape it scans for.
const REQUIRE_RE = new RegExp("(?<![\\w$])" + REQ + "\\s*\\(", "g");
const CREATE_REQUIRE_RE = new RegExp("(?<![\\w$])" + CR + "(?![\\w$])", "g");
const DYNAMIC_IMPORT_RE = new RegExp("(?<![\\w$.])" + IMP + "\\s*\\(", "g");
// A static import or export-from clause starts a line, or follows `;`, `}` or the `/` that closes
// a block comment; a declaration cannot sit anywhere else.
const STATIC_IMPORT_RE = new RegExp(
  "(?<=^[ \\t]*|[;}/][ \\t]*)(?:" + IMP + "|ex" + "port)(?:(?=[\\s{*])[^;\"'`()]*?\\bfrom\\s*|\\s*)(?=[\"'`])",
  "gm",
);
const META_URL = IMP + "\\s*\\.\\s*meta\\s*\\.\\s*url";
const CREATE_REQUIRE_CALL = new RegExp(
  "^\\s*\\(\\s*(?:" + META_URL + "|fileURLToPath\\s*\\(\\s*" + META_URL + "\\s*\\))\\s*\\)\\s*\\(",
);
const NODE_MODULE_BRACES = new RegExp(IMP + "\\s*\\{([^}]*)\\}\\s*from\\s*([\"'])(?:node:)?module\\2", "g");
const VITEST_BRACES = new RegExp(IMP + "\\s*\\{([^}]*)\\}\\s*from\\s*([\"'])" + VITEST + "\\2", "g");
const PURE_BRACE_CLAUSE = new RegExp("^" + IMP + "\\s*\\{[^}]*\\}\\s*from\\s*$");
const VI_WORD_RE = new RegExp("(?<![\\w$])" + V + "(?![\\w$])", "g");
const VI_MEMBER_RE = new RegExp(
  "(?<![\\w$])" + V + "\\s*\\.\\s*(mock|unmock|doMock|doUnmock|importActual|importMock)(?![\\w$])",
  "g",
);
const VI_KINDS = new Set(["mock", "unmock", "doMock", "doUnmock", "importActual", "importMock"]);
const LOADING_KINDS = new Set(["importActual", "importMock"]);
// What follows a scanned member that is read, stored, passed or used as a template tag.
const VALUE_USE = /^\s*(?:\.\s*[A-Za-z_$]|\?\.|\[|`|=(?!=)|[;,)\]}])/;
// A space and a word that cannot continue an expression, as as, in, instanceof and of can.
const PROSE_WORD = /^[ \t]+(?!(?:as|in|instanceof|of)(?![\w$]))[A-Za-z]/;
const VI_VALUE = V + " value";
const VI_MEMBER_VALUE = V + " member value";
const isQuote = (c) => typeof c === "string" && c.length === 1 && QUOTES.includes(c);

// Why a value that is not a path into a heavy package is not classified, or null when it is. A
// built value must pass safeValue. A literal holding a heavy package word is unclassified. A
// literal starting with `.` is resolved against the scanned file's directory, and one starting
// with `/` is taken as written; either must then pass safeValue as a built path. Any other literal
// fails only on a node_modules segment.
function valueProblem(ctx, value, built) {
  if (built) return safeValue(value, true, ctx.fsView) ? null : "path";
  // A URL scheme other than node: loads through Node's own loader (ARCH, story version 4, Item 2).
  if (schemeLoad(value)) return "scheme";
  if (HEAVY_WORDS.test(value)) return "heavy word";
  if (value.startsWith(".")) {
    return safeValue(path.resolve(path.dirname(ctx.selfAbs), value), true, ctx.fsView) ? null : "path";
  }
  if (value.startsWith("/")) return safeValue(value, true, ctx.fsView) ? null : "path";
  return hasNodeModules(value) ? "path" : null;
}

// Records a module that a scanned loader reaches by a relative or built path, for scannedFiles.
function noteLoad(ctx, value, built) {
  if (built) ctx.loads.push(value);
  else if (value.startsWith(".")) ctx.loads.push(path.resolve(path.dirname(ctx.selfAbs), value));
}

// The [start, end) ranges of the brace lists that `re` matches in src.
function braceRanges(src, re) {
  return [...src.matchAll(re)].map((m) => {
    const start = m.index + m[0].indexOf("{") + 1;
    return [start, start + m[1].length];
  });
}

// True when `name` at `index` is one whole item of a brace list in `ranges`.
function braceItem(ranges, src, index, name) {
  const range = ranges.find(([start, end]) => index >= start && index < end);
  if (!range) return false;
  const list = src.slice(range[0], range[1]);
  const at = index - range[0];
  const to = list.indexOf(",", at);
  return list.slice(list.lastIndexOf(",", at) + 1, to === -1 ? list.length : to).trim() === name;
}

// Classifies every require call, createRequire occurrence, dynamic import call and static import
// or export-from clause in ctx.src. Escapes go to `escapes`; unclassified forms go to `flag`.
function scanLoaders(ctx, flag, escapes) {
  const { src } = ctx;
  const escape = (index, kind, spec) => escapes.push({ kind, spec, line: lineNo(src, index) });
  // One resolved target. esm: an ESM import, where the guard's mock replaces a guarded specifier.
  // end: the index just past the matched shape, for flag. report: the flag function to use (flag,
  // unless the caller drops the form through deadClause); escapes never go through it.
  const target = (index, end, kind, label, value, built, esm, report = flag) => {
    if (!built && value === VITEST) {
      report(index, VITEST + " " + IMP, end);
      return;
    }
    const spec = heavyIn(value);
    if (spec) {
      if (!(esm && !built && value === spec)) escape(index, kind, spec);
      return;
    }
    // require and createRequire load the module's whole graph through Node's own loader, outside
    // vitest's mocker, so only a Node builtin is classified there (ARCH, story version 3, Item 1).
    if (kind === REQ) {
      if (built || !isBuiltin(value)) report(index, label, end);
      return;
    }
    if (valueProblem(ctx, value, built)) report(index, label, end);
    else noteLoad(ctx, value, built);
  };
  // A call whose first argument is not empty, one plain literal or a resolvable const. residual:
  // a dynamic import, flagged only when its head literal names a heavy word or node_modules.
  const unresolved = (index, end, kind, label, head, residual) => {
    const value = head ? literalValue(head) : null;
    const spec = value === null ? undefined : heavyIn(value);
    if (spec) escape(index, kind, spec);
    else if (!residual || (value !== null && (HEAVY_WORDS.test(value) || hasNodeModules(value) || schemeLoad(value)))) {
      flag(index, label, end);
    }
  };
  const call = (index, end, rest, kind, label, esm) => {
    const head = LITERAL_HEAD.exec(rest);
    if (quotedCallText(src, index, rest, head) || EMPTY_ARG.test(rest)) return;
    const lit = LITERAL_ARG.exec(rest);
    const id = lit ? null : IDENT_ARG.exec(rest);
    const arg = lit ? { value: literalValue(lit), built: false } : id ? constValue(ctx, id[1], 0) : null;
    if (arg === null) unresolved(index, end, kind, label, head, esm);
    else target(index, end, kind, label, arg.value, arg.built, esm);
  };
  for (const m of src.matchAll(REQUIRE_RE)) {
    call(m.index, m.index + m[0].length, src.slice(m.index + m[0].length), REQ, REQ + " call", false);
  }
  for (const m of src.matchAll(DYNAMIC_IMPORT_RE)) {
    call(m.index, m.index + m[0].length, src.slice(m.index + m[0].length), IMP, IMP + " call", true);
  }
  const nodeModuleLists = braceRanges(src, NODE_MODULE_BRACES);
  for (const m of src.matchAll(CREATE_REQUIRE_RE)) {
    const rest = src.slice(m.index + m[0].length);
    // Text: before a quote, before a backslash, or followed by a prose word. One directly after a
    // quote is classified as code, as a quoted loader call is (after the off-rail build of 7fa027e9).
    if (isQuote(rest[0]) || rest[0] === "\\" || PROSE_WORD.test(rest)) continue;
    if (braceItem(nodeModuleLists, src, m.index, CR)) continue;
    const head = CREATE_REQUIRE_CALL.exec(rest);
    if (head) {
      call(m.index, m.index + m[0].length + head[0].length, rest.slice(head[0].length), REQ, CR + " call", false);
      continue;
    }
    const paren = /^\s*\(/.exec(rest);
    flag(m.index, CR + (paren ? " call" : " value"), m.index + m[0].length + (paren ? paren[0].length : 0));
  }
  for (const m of src.matchAll(STATIC_IMPORT_RE)) {
    const after = m.index + m[0].length;
    const head = LITERAL_HEAD.exec(src.slice(after));
    const end = head ? after + head[0].length : after;
    // A clause that provably cannot run as a declaration (deadClause) is not flagged; its escapes
    // are still recorded.
    const report = deadClause(ctx, m.index, end, m[0]) ? () => {} : flag;
    if (!head) {
      report(m.index, IMP + " from", after);
      continue;
    }
    const value = literalValue(head);
    if (value !== VITEST) target(m.index, end, IMP, IMP + " from", value, false, true, report);
    else if (!PURE_BRACE_CLAUSE.test(m[0])) report(m.index, VITEST + " " + IMP, end);
  }
}

// Flags the vitest helper object reached as a value. A whole-word occurrence of its name is
// classified when it is followed by `.`, `[` or `?.` (a member, scanned above), is one whole item
// of a vitest import brace list, or is text: directly after or before a quote, or followed by a
// space and a word other than as, in, instanceof or of. One preceded by `.` is a member of
// something else and is flagged. A scanned member read, stored, passed or used as a template tag
// is flagged.
function scanViValues(ctx, flag) {
  const { src } = ctx;
  const lists = braceRanges(src, VITEST_BRACES);
  for (const m of src.matchAll(VI_WORD_RE)) {
    const before = src[m.index - 1];
    const rest = src.slice(m.index + m[0].length);
    if (before !== "." && /^\s*(?:\.|\[|\?\.)/.test(rest)) continue;
    if (before !== "." && (isQuote(before) || isQuote(rest[0]) || PROSE_WORD.test(rest))) continue;
    if (before !== "." && braceItem(lists, src, m.index, V)) continue;
    flag(m.index, VI_VALUE, m.index + m[0].length);
  }
  for (const m of src.matchAll(VI_MEMBER_RE)) {
    const rest = src.slice(m.index + m[0].length);
    if (isQuote(src[m.index - 1]) || /^\s*\(/.test(rest)) continue;
    if (VALUE_USE.test(rest)) flag(m.index, VI_MEMBER_VALUE, m.index + m[0].length);
  }
}

// Every file the full scan reads: the unit-tier test files, tests/setup.mjs, every module under
// tests/_helpers and tests/helpers, every non-test module under tests/unit, and every module
// under tests/ that a scanned file reaches through a relative or path-built literal in an
// import, export-from, importActual or importMock (a require of such a path is unclassified and
// not followed). Nothing is exempted.
function scannedFiles() {
  const isModule = (name) => /\.(?:mjs|cjs|js)$/.test(name);
  const toRel = (abs) => path.relative(REPO_ROOT, abs).split(path.sep).join("/");
  const out = new Set(unitTierFiles());
  out.add("tests/setup.mjs");
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && isModule(ent.name)) out.add(toRel(abs));
    }
  };
  for (const dir of ["_helpers", "helpers", "unit"]) walk(path.join(REPO_ROOT, "tests", dir));
  const queue = [...out];
  while (queue.length > 0) {
    const rel = queue.shift();
    for (const abs of scan(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"), rel).loads) {
      const found = toRel(abs);
      if (!found.startsWith("tests/") || found.startsWith("tests/.tmp/") || out.has(found)) continue;
      if (!isModule(found) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      out.add(found);
      queue.push(found);
    }
  }
  return [...out].sort();
}

const UNLISTED = "tests/unit/synthetic-unlisted.test.mjs";
const SYNTH_UNMOCK_TRANSFORMERS = VI + "unmock(" + q(XENOVA) + ");\n";
const SYNTH_IMPORT_ACTUAL_LANCE = "const real = await " + VI + "importActual(" + q(LANCE) + ");\n";
const SYNTH_SPREAD_LANCE =
  VI + "mock(" + q(LANCE) + ", async (" + IO + ") => ({ ...(await " + IO + "()), connect: () => null }));\n";
const SYNTH_UNRELATED_SPREAD =
  VI + "doMock(" + q("../../packages/rag/src/utils.mjs") + ", async (" + IO + ") => {\n" +
  "  const actual = await " + IO + "();\n" +
  "  return { ...actual };\n" +
  "});\n";

// The two imports and the repo-root const that a path-built identifier needs (lines 1 to 3).
const PATH_HEADER =
  "import path from " + q("node:path") + ";\n" +
  "import { fileURLToPath } from " + q("node:url") + ";\n" +
  "const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), " + q("../..") + ");\n";

const REPLACED_COMMENTS = {
  "tests/unit/failed-git-status-stops-callers.test.mjs": [
    "// Keeps server/planner.mjs from loading transformers/onnx (see planner-llm-timeout-server.test.mjs).",
  ],
  "tests/unit/plan-ready-heading-only-edit-target.test.mjs": [
    "// Keep the static import chain off @xenova/transformers + onnxruntime-node (same mock as",
  ],
  "tests/unit/planner-decomposed-gate.test.mjs": [
    "// Mock the RAG tools chain so beforeAll dynamic import of planner.mjs does not",
    "// transitively load @xenova/transformers + onnxruntime-node. See",
  ],
  "tests/unit/planner-dropped-step-diagnostics.test.mjs": [
    "// Importing planner.mjs transitively pulls the RAG tools chain (@xenova/transformers + onnxruntime).",
    "// Mocked exactly as planner-decomposed-gate.test.mjs does.",
  ],
  "tests/unit/planner-llm-call-progress-supplement-timeout.test.mjs": [
    "// Keep importing server/planner.mjs from loading transformers/onnx (see planner-llm-timeout-server.test.mjs).",
  ],
  "tests/unit/planner-llm-timeout-server.test.mjs": [
    "// Keep importing server/planner.mjs from loading transformers/onnx (see planner-note-step-degeneracy.test.mjs).",
  ],
  "tests/unit/planner-note-step-degeneracy.test.mjs": [
    " * The RAG tools chain is mocked so importing planner.mjs does not pull in transformers/onnx.",
    "// Mock the RAG tools chain so importing planner.mjs does not transitively load",
    "// @xenova/transformers + onnxruntime-node. See planner-decomposed-gate.test.mjs.",
  ],
};

describe("UNIT_TIER_HEAVY_MODULE_OPT_OUTS", () => {
  it("is frozen and lists exactly rag-embed-lock-cli and rag-init-reset", () => {
    expect(Object.isFrozen(UNIT_TIER_HEAVY_MODULE_OPT_OUTS)).toBe(true);
    expect([...UNIT_TIER_HEAVY_MODULE_OPT_OUTS]).toEqual([
      "tests/unit/rag-embed-lock-cli.test.mjs",
      "tests/unit/rag-init-reset.test.mjs",
    ]);
  });

  it("every entry exists on disk", () => {
    const missing = UNIT_TIER_HEAVY_MODULE_OPT_OUTS.filter((rel) => {
      const abs = path.join(REPO_ROOT, rel);
      return !(fs.existsSync(abs) && fs.statSync(abs).isFile());
    });
    expect(UNIT_TIER_HEAVY_MODULE_OPT_OUTS.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it("each listed file unmocks lancedb at top level and never escapes transformers", () => {
    const unmockLine = VI + "unmock(" + q(LANCE) + ");";
    const failures = [];
    for (const rel of UNIT_TIER_HEAVY_MODULE_OPT_OUTS) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (!src.split("\n").includes(unmockLine)) failures.push(`${rel}: no line that is exactly ${unmockLine}`);
      for (const kind of escapesOf(src, XENOVA, rel)) failures.push(`${rel}: ${kind} of ${XENOVA}`);
    }
    expect(UNIT_TIER_HEAVY_MODULE_OPT_OUTS.length).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });
});

describe("opt-out detector", () => {
  it("flags an unlisted file that unmocks, importActuals or importOriginal-spreads a heavy package", () => {
    expect(violationsFor(UNLISTED, SYNTH_UNMOCK_TRANSFORMERS)).toEqual([`${UNLISTED}: unmock of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, SYNTH_IMPORT_ACTUAL_LANCE)).toEqual([`${UNLISTED}: importActual of ${LANCE}`]);
    expect(violationsFor(UNLISTED, SYNTH_SPREAD_LANCE)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
  });

  it("does not flag an importOriginal spread for an unrelated specifier", () => {
    expect(HEAVY.flatMap((spec) => escapesOf(SYNTH_UNRELATED_SPREAD, spec))).toEqual([]);
    expect(violationsFor(UNLISTED, SYNTH_UNRELATED_SPREAD)).toEqual([]);
  });

  it("every unit-tier file that escapes a heavy package is on the opt-out list", () => {
    const files = scannedFiles();
    for (const rel of [SELF, "tests/setup.mjs", GUARD]) expect(files).toContain(rel);
    const violations = [];
    const escaping = [];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (HEAVY.some((spec) => escapesOf(src, spec, rel).length > 0)) escaping.push(rel);
      violations.push(...violationsFor(rel, src));
    }
    expect(violations).toEqual([]);
    for (const rel of UNIT_TIER_HEAVY_MODULE_OPT_OUTS) {
      expect(files, rel).toContain(rel);
      expect(escaping, rel).toContain(rel);
    }
  });

  it("flags a heavy package named through import() as an unclassified call", () => {
    const mockViaImport = VI + "mock(" + IMP + "(" + q(LANCE) + "), () => ({ connect: () => null }));\n";
    const actualViaImport = "const real = await " + VI + "importActual(" + IMP + "(" + q(XENOVA) + "));\n";
    expect(violationsFor(UNLISTED, mockViaImport)).toEqual([`${UNLISTED}:1: unclassified mock call`]);
    expect(violationsFor(UNLISTED, actualViaImport)).toEqual([`${UNLISTED}:1: unclassified importActual call`]);
    expect(escapesOf(mockViaImport, LANCE)).toEqual([]);
  });

  it("flags a heavy package held in a variable unless the variable is one const string literal", () => {
    const built = "const SPEC = " + q("@lancedb") + " + " + q("/lancedb") + ";\n" + VI + "unmock(SPEC);\n";
    const imported = "import { SPEC } from " + q("./specs.mjs") + ";\n" + VI + "doUnmock(SPEC);\n";
    const bound = "const SPEC = " + q(LANCE) + ";\n" + VI + "unmock(SPEC);\n";
    const unrelated = "const SPEC = " + q("../../packages/rag/src/utils.mjs") + ";\n" + VI + "doUnmock(SPEC);\n";
    expect(violationsFor(UNLISTED, built)).toEqual([`${UNLISTED}:2: unclassified unmock call`]);
    expect(violationsFor(UNLISTED, imported)).toEqual([`${UNLISTED}:2: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, bound)).toEqual([`${UNLISTED}: unmock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, unrelated)).toEqual([]);
  });

  // Inert text (second amendment after the ARCH story-version-3 review). Each source holds one shape
  // the loader rules flag, starting in text a parse proves cannot run, so nothing is flagged. The
  // same sources scanned under a .ts name (no inert text) are flagged, so no row is vacuous.
  it("does not flag a loader shape that starts inside a string literal, untagged template text, a comment or a regex literal", () => {
    const shape = REQ + "('./local.mjs')";
    const literal = "const a = [" + q("const e = " + shape + ";") + "];\n";
    const sources = [
      ["double-quoted string", literal],
      ["template text", "const b = { jest: `const x = " + shape + ";\\nmore` };\n"],
      ["template text after a substitution", "const c = `before ${1 + 1} after " + shape + "`;\n"],
      ["block comment", "/**\n * (" + IMP + " { " + CR + " as cr })\n */\nexport const d = 1;\n"],
      ["single-quoted string", "const f = 'const r = " + CR + "(" + IMP + ".meta.url);';\n"],
      ["regex literal", "const g = /" + REQ + "(x)/;\n"],
      [
        "spread-only factory of an evaluator module",
        VI + "mock(" + q("node:child_process") + ", async (io) => ({ ...(await io()), spawn: () => null }));\n" + literal,
      ],
    ];
    const asTs = "tests/unit/synthetic-inert.test.ts";
    expect(Object.fromEntries(sources.map(([label, src]) => [label, scan(src).unclassified]))).toEqual(
      Object.fromEntries(sources.map(([label]) => [label, []])),
    );
    expect(sources.filter(([, src]) => scan(src, asTs).unclassified.length === 0).map(([label]) => label)).toEqual([]);
  });

  it("still flags a loader shape in a template substitution, a tagged template, a file holding an evaluator handle, a file that does not parse or a file that is not JavaScript", () => {
    const shape = REQ + "('./local.mjs')";
    const literal = "const a = " + q("x = " + shape) + ";\n";
    const flagged = [
      ["template substitution", "const c = `${" + shape + "}`;\n"],
      ["tagged template", "const t = String.raw`" + shape + "`;\n"],
      [
        "createRequire at the start of a tagged template",
        "const t = String.raw`" + CR + "(" + IMP + ".meta.url)(" + q("./local.mjs") + ")`;\n",
      ],
      ["eval", literal + "eval(a);\n"],
      ["Function", literal + "new Function(a)();\n"],
      ["constructor", literal + "(async () => {}).constructor(a)();\n"],
      ["vm import", IMP + " vm from " + q("node:vm") + ";\n" + literal],
      ["child_process import", IMP + " { execSync } from " + q("child_process") + ";\n" + literal],
      ["computed dynamic import", literal + "async function load() {\n  return " + IMP + "(a);\n}\n"],
      [
        "factory that uses the original",
        VI + "mock(" + q("node:child_process") + ", async (io) => ({ run: (await io()).execSync }));\n" + literal,
      ],
      ["syntax error", literal + "const = ;\n"],
    ];
    expect(scan(literal).unclassified).toEqual([]);
    expect(flagged.filter(([, src]) => scan(src).unclassified.length === 0).map(([label]) => label)).toEqual([]);
    expect(scan(literal, "tests/unit/synthetic-inert.test.ts").unclassified.map((u) => u.kind)).toEqual([REQ + " call"]);
  });

  // After the off-rail build of 7fa027e9. A static import clause inside a regex literal whose clause
  // holds a backslash other than a u escape cannot run as a declaration in any file, so it is dropped
  // even beside an evaluator handle (the eval call in each source), where no literal text is inert.
  // Every flagged row, and every dropped row under a .ts name, keeps it flagged.
  it("drops a static import clause in a regex literal only when a backslash makes it invalid code", () => {
    const handle = "eval(String(re));\n";
    const inRegex = (clause, spec) => "const re = /" + clause + " from " + spec + ";/;\n" + handle;
    const escapedSpec = '"\\.\\/y\\.mjs"';
    const braces = IMP + " \\{[^}]*\\bx\\b[^}]*\\}";
    const dead = [
      ["escaped brace list", inRegex(braces, escapedSpec)],
      [
        "escaped brace list from vitest",
        "const re = /" + IMP + " \\{[^}]*\\bafterEach\\b[^}]*\\} from '" + VITEST + "'/;\n" + handle,
      ],
    ];
    const flagged = [
      ["clause without a backslash", inRegex(IMP + " x", escapedSpec)],
      ["clause whose only backslash starts a u escape", inRegex(IMP + " \\u0078", escapedSpec)],
      ["heavy package word", inRegex(braces, '"' + LANCE.replace("/", "\\/") + '"')],
      ["clause in a string literal", 'const s = ";' + IMP + " \\{ x \\} from '.\\/y.mjs'" + '";\n' + handle],
      ["file that does not parse", inRegex(braces, escapedSpec) + "const = ;\n"],
    ];
    const asTs = "tests/unit/synthetic-inert.test.ts";
    expect(Object.fromEntries(dead.map(([label, src]) => [label, scan(src).unclassified]))).toEqual(
      Object.fromEntries(dead.map(([label]) => [label, []])),
    );
    expect(flagged.filter(([, src]) => scan(src).unclassified.length === 0).map(([label]) => label)).toEqual([]);
    expect(dead.filter(([, src]) => scan(src, asTs).unclassified.length === 0).map(([label]) => label)).toEqual([]);
  });

  it("keeps a heavy-package escape and a heavy word flagged inside a string literal or a comment", () => {
    const inString = "const a = " + q("x = " + REQ + "('" + LANCE + "')") + ";\n";
    const inComment = "/* " + REQ + "('" + ONNX + "') */\nexport const b = 1;\n";
    const heavyWord = "const c = " + q("x = " + REQ + "('onnx" + "runtime-web')") + ";\n";
    expect(escapesOf(inString, LANCE)).toEqual([REQ]);
    expect(escapesOf(inComment, ONNX)).toEqual([REQ]);
    expect(scan(heavyWord).unclassified.map((u) => u.kind)).toEqual([REQ + " call"]);
  });

  // After the ARCH story-version-4 review, Item 1. Each flagged source holds a loader whose name the
  // regex shapes see only in a comment, or not at all; each accepted source holds a require use or a
  // comment shape that cannot load.
  it("flags a loader whose name sits in a comment while its parenthesis is code, and a loader call or require use the scanned shapes miss", () => {
    const repo = q("../../packages/rag/src/index.mjs");
    const missed = (name) => name + " call the scanned shapes miss";
    const inFn = (body) => "async function load() {\n  return " + body + ";\n}\n";
    const flagged = [
      ["require named in a trailing line comment", "const m = " + REQ + " // " + REQ + "\n(" + repo + ");\n", [REQ + " call", missed(REQ)]],
      ["require named on a line comment", "const m = " + REQ + "\n// " + REQ + "\n(" + repo + ");\n", [REQ + " call", missed(REQ)]],
      ["import named in a trailing line comment", inFn(IMP + " // " + IMP + "\n(" + repo + ")"), [missed(IMP)]],
      [
        "importActual named in a trailing line comment",
        inFn(VI + "importActual // " + VI + "importActual\n(" + repo + ")"),
        [missed(V + ".importActual")],
      ],
      ["require with a block comment before its parenthesis", "const m = " + REQ + "/**/(" + repo + ");\n", [missed(REQ)]],
      ["import with a block comment before its parenthesis", inFn(IMP + "/**/(" + repo + ")"), [missed(IMP)]],
      [
        "doUnmock of a heavy package with a block comment before its parenthesis",
        VI + "doUnmock/**/(" + q(LANCE) + ");\n",
        [missed(V + ".doUnmock")],
      ],
      ["parenthesised require", "const m = (" + REQ + ")(" + repo + ");\n", [missed(REQ), REQ + " value"]],
      ["require stored and called", "const r = " + REQ + ";\nconst m = r(" + repo + ");\n", [REQ + " value"]],
      ["createRequire used as a template tag", "const r = " + CR + "`x`;\n", [missed(CR)]],
    ];
    expect(flagged.map(([label, src]) => [label, scan(src).unclassified.map((u) => u.kind)])).toEqual(
      flagged.map(([label, , kinds]) => [label, kinds]),
    );
    expect(violationsFor(UNLISTED, VI + "doUnmock/**/(" + q(LANCE) + ");\n")).toEqual([
      `${UNLISTED}:1: unclassified ${missed(V + ".doUnmock")}`,
    ]);
    const accepted = [
      ["require.cache", "const keys = Object.keys(" + REQ + ".cache);\n"],
      ["require.resolve", "const where = " + REQ + ".resolve(" + q("node:fs") + ");\n"],
      ["typeof require", "const hasRequire = typeof " + REQ + " === " + q("function") + ";\n"],
      [
        "a clause that spans two line comments",
        "// " + "ex" + "port the loader\n// from " + q("https://example.invalid/m.mjs") + "\n" + "ex" + "port const x = 1;\n",
      ],
    ];
    expect(accepted.map(([label, src]) => [label, scan(src).unclassified])).toEqual(accepted.map(([label]) => [label, []]));
  });

  // After the ARCH story-version-4 review, Item 2. A URL-scheme loader literal is unclassified and
  // makes the file's literal text live; a filesystem write does too when the file's code also
  // reaches a loader. Each accepted source keeps the literal inert.
  it("treats a URL-scheme loader literal or a filesystem write beside a loader as an evaluator handle, and flags a URL-scheme load in every loader", () => {
    const shape = REQ + "('./local.mjs')";
    const literal = "const a = " + q("x = " + shape) + ";\n";
    const inFn = (body) => "async function load() {\n  return " + body + ";\n}\n";
    const dataUrl = q("data:text/javascript," + "ex" + "port default 1");
    const schemes = [
      ["data: dynamic import", inFn(IMP + "(" + dataUrl + ")") + literal, [REQ + " call", IMP + " call"]],
      ["https: dynamic import", inFn(IMP + "(" + q("https://example.invalid/m.mjs") + ")") + literal, [REQ + " call", IMP + " call"]],
      ["file: static import", IMP + " m from " + q("file:///tmp/m.mjs") + ";\n" + literal, [REQ + " call", IMP + " from"]],
      ["data: importActual", inFn(VI + "importActual(" + dataUrl + ")") + literal, ["importActual call", REQ + " call"]],
      ["data: require", "const m = " + REQ + "(" + dataUrl + ");\n" + literal, [REQ + " call", REQ + " call"]],
    ];
    const writeThen = (write, load) => literal + write + "\n" + inFn(load);
    const writes = [
      ["writeFileSync then dynamic import", writeThen("fs.writeFileSync(" + q("./gen.mjs") + ", a);", IMP + "(" + q("./gen.mjs") + ")")],
      ["appendFileSync then require", writeThen("fs.appendFileSync(" + q("./gen.cjs") + ", a);", REQ + "(" + q("node:fs") + ")")],
      [
        "copyFileSync then importActual",
        writeThen("fs.copyFileSync(" + q("./a.mjs") + ", " + q("./gen.mjs") + ");", VI + "importActual(" + q("./gen.mjs") + ")"),
      ],
      [
        "destructured renameSync then importMock",
        writeThen(
          "const { renameSync: mv } = fs;\nmv(" + q("./a.mjs") + ", " + q("./gen.mjs") + ");",
          VI + "importMock(" + q("./gen.mjs") + ")",
        ),
      ],
      ["write stream then dynamic import", writeThen("fs.createWriteStream(" + q("./gen.mjs") + ").end(a);", IMP + "(" + q("./gen.mjs") + ")")],
    ];
    const accepted = [
      ["write without a loader", literal + "fs.writeFileSync(" + q("./gen.mjs") + ", a);\n"],
      ["loader without a write", literal + inFn(IMP + "(" + q("./other.mjs") + ")")],
      [
        "static imports beside a write",
        IMP + " fs from " + q("node:fs") + ";\n" + IMP + " { x } from " + q("./helper.mjs") + ";\n" + literal +
          "fs.writeFileSync(" + q("./gen.mjs") + ", x);\n",
      ],
    ];
    expect(schemes.map(([label, src]) => [label, scan(src).unclassified.map((u) => u.kind)])).toEqual(
      schemes.map(([label, , kinds]) => [label, kinds]),
    );
    expect(writes.map(([label, src]) => [label, scan(src).unclassified.map((u) => u.kind)])).toEqual(
      writes.map(([label]) => [label, [REQ + " call"]]),
    );
    expect(accepted.map(([label, src]) => [label, scan(src).unclassified])).toEqual(accepted.map(([label]) => [label, []]));
  });

  it("flags a heavy package mocked with an options object, a function reference or no factory", () => {
    const options = VI + "mock(" + q(XENOVA) + ", { spy: true });\n";
    const optionsViaImport = VI + "mock(" + IMP + "(" + q(LANCE) + "), { spy: true });\n";
    const fnRef = VI + "mock(" + q(LANCE) + ", makeLance);\n";
    const automock = VI + "doMock(" + q(LANCE) + ");\n";
    const stub = VI + "mock(" + q(LANCE) + ", () => ({ connect: () => null }));\n";
    expect(violationsFor(UNLISTED, options)).toEqual([`${UNLISTED}: mock of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, optionsViaImport)).toEqual([`${UNLISTED}:1: unclassified mock call`]);
    expect(violationsFor(UNLISTED, fnRef)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, automock)).toEqual([`${UNLISTED}: doMock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, stub)).toEqual([]);
  });

  it("flags a concatenated specifier, an importOriginal call with an argument and bracket access to vi", () => {
    const concat = VI + "unmock(" + q("@lancedb") + " + " + q("/lancedb") + ");\n";
    const ioArg = VI + "mock(" + q("../x.mjs") + ", async (" + IO + ") => await " + IO + "(" + q(LANCE) + "));\n";
    const bracket = "v" + "i[" + q("un" + "mock") + "](" + q(LANCE) + ");\n";
    expect(violationsFor(UNLISTED, concat)).toEqual([`${UNLISTED}:1: unclassified unmock call`]);
    expect(violationsFor(UNLISTED, ioArg)).toEqual([`${UNLISTED}:1: unclassified ${IO} call`]);
    expect(violationsFor(UNLISTED, bracket)).toEqual([`${UNLISTED}:1: unclassified vi member access`]);
  });

  it("ignores an unclassified form only on a line comment and flags a heavy escape on any line", () => {
    const commentedVariable = "// " + VI + "doMock(LEASE_PATH, async (io) => ({}));\n";
    const commentedEscape = "// " + VI + "unmock(" + q(LANCE) + ");\n";
    const docLine = " * " + VI + "doMock(LEASE_PATH);\n";
    expect(violationsFor(UNLISTED, commentedVariable)).toEqual([]);
    expect(violationsFor(UNLISTED, commentedEscape)).toEqual([`${UNLISTED}: unmock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, docLine)).toEqual([`${UNLISTED}:1: unclassified doMock call`]);
  });

  it("exempts a listed file only for its lancedb escapes", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    expect(violationsFor(listed, VI + "unmock(" + q(LANCE) + ");\n")).toEqual([]);
    expect(violationsFor(listed, VI + "unmock(" + q(XENOVA) + ");\n")).toEqual([`${listed}: unmock of ${XENOVA}`]);
    expect(violationsFor(listed, VI + "doUnmock(SPEC);\n")).toEqual([`${listed}:1: unclassified doUnmock call`]);
  });

  it("classifies an identifier bound to path.join or path.resolve of the repo root and string literals", () => {
    const src =
      PATH_HEADER +
      "const LEASE_PATH = path.join(ROOT, " + q("packages/mcp-rks/src/shared/project-lease.mjs") + ");\n" +
      "const INIT_PATH = path.resolve(path.dirname(LEASE_PATH), " + q("../tools/governor-init.mjs") + ");\n" +
      VI + "doMock(LEASE_PATH, async (io) => ({ ...(await io()) }));\n" +
      VI + "doUnmock(LEASE_PATH);\n" +
      "const real = await " + VI + "importActual(INIT_PATH);\n";
    expect(violationsFor(UNLISTED, src)).toEqual([]);
    expect(HEAVY.flatMap((spec) => escapesOf(src, spec))).toEqual([]);
  });

  it("flags a heavy package reached through path.join of the repo root as an escape", () => {
    const lance =
      PATH_HEADER + "const LANCE_PATH = path.join(ROOT, " + q("node_modules") + ", " + q("@lancedb") + ", " + q("lancedb") + ");\n";
    const xenova = PATH_HEADER + "const XENOVA_PATH = path.resolve(ROOT, " + q("node_modules/" + XENOVA) + ");\n";
    const spread = VI + "doMock(LANCE_PATH, async (" + IO + ") => ({ ...(await " + IO + "()) }));\n";
    const stub = VI + "doMock(LANCE_PATH, () => ({ connect: () => null }));\n";
    expect(violationsFor(UNLISTED, lance + VI + "doUnmock(LANCE_PATH);\n")).toEqual([`${UNLISTED}: doUnmock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, lance + spread)).toEqual([`${UNLISTED}: doMock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, xenova + "const real = await " + VI + "importActual(XENOVA_PATH);\n")).toEqual([
      `${UNLISTED}: importActual of ${XENOVA}`,
    ]);
    expect(violationsFor(UNLISTED, lance + stub)).toEqual([]);
  });

  it("flags a path-built identifier that leaves the repo root, enters node_modules or lacks the node:path import", () => {
    const outside = PATH_HEADER + "const OUT = path.join(ROOT, " + q("..") + ", " + q("elsewhere.mjs") + ");\n" + VI + "doUnmock(OUT);\n";
    const dependency =
      PATH_HEADER + "const DEP = path.join(ROOT, " + q("node_modules") + ", " + q("left-pad") + ");\n" + VI + "doUnmock(DEP);\n";
    const noPathImport =
      PATH_HEADER.split("\n").slice(1).join("\n") +
      "const P = path.join(ROOT, " + q("packages/mcp-rks/src/shared/project-lease.mjs") + ");\n" +
      VI + "doUnmock(P);\n";
    expect(violationsFor(UNLISTED, outside)).toEqual([`${UNLISTED}:5: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, dependency)).toEqual([`${UNLISTED}:5: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, noPathImport)).toEqual([`${UNLISTED}:4: unclassified doUnmock call`]);
  });

  it("does not resolve an identifier the file binds again as a parameter, a destructured name or a second declaration", () => {
    const decl = PATH_HEADER + "const LEASE_PATH = path.join(ROOT, " + q("packages/mcp-rks/src/shared/project-lease.mjs") + ");\n";
    const parameter = decl + "function reset(LEASE_PATH) {\n  " + VI + "doUnmock(LEASE_PATH);\n}\n";
    const destructured = decl + "for (const { LEASE_PATH } of cases) " + VI + "doUnmock(LEASE_PATH);\n";
    const redeclared = decl + "{\n  let LEASE_PATH = " + q("../x.mjs") + ";\n  " + VI + "doUnmock(LEASE_PATH);\n}\n";
    const pathParameter = decl + "function reset(path) {\n  " + VI + "doUnmock(LEASE_PATH);\n}\n";
    const shadowedLiteral =
      "const SPEC = " + q("../../packages/rag/src/utils.mjs") + ";\n" + "function reset(SPEC) {\n  " + VI + "doUnmock(SPEC);\n}\n";
    expect(violationsFor(UNLISTED, decl + VI + "doUnmock(LEASE_PATH);\n")).toEqual([]);
    expect(violationsFor(UNLISTED, parameter)).toEqual([`${UNLISTED}:6: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, destructured)).toEqual([`${UNLISTED}:5: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, redeclared)).toEqual([`${UNLISTED}:7: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, pathParameter)).toEqual([`${UNLISTED}:6: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, shadowedLiteral)).toEqual([`${UNLISTED}:3: unclassified doUnmock call`]);
  });

  it("does not flag a call shape that sits directly after a quote and still flags a heavy escape there", () => {
    const quotedLiteral = "expect(self).toContain('" + VI + "mock(" + q("../x.mjs") + "');\n";
    const quotedParen = "const MOCK_CALL = '" + VI + "mock(';\n";
    const backtick = " * `require(` / `" + VI + "mock(` position\n";
    const quotedHeavy = "expect(src).toContain('" + VI + "unmock(" + q(LANCE) + "');\n";
    const quotedIdentifier = "expect(src).toContain('" + VI + "doMock(LEASE_PATH');\n";
    const spaceBeforeQuote = "const MOCK_CALL = ' " + VI + "mock(';\n";
    expect(violationsFor(UNLISTED, quotedLiteral)).toEqual([]);
    expect(violationsFor(UNLISTED, quotedParen)).toEqual([]);
    expect(violationsFor(UNLISTED, backtick)).toEqual([]);
    expect(violationsFor(UNLISTED, quotedHeavy)).toEqual([`${UNLISTED}: unmock of ${LANCE}`]);
    // Under a .ts name no text is inert, so only the quote rule can drop a form there.
    const asTs = "tests/unit/synthetic-unlisted.test.ts";
    for (const src of [quotedLiteral, quotedParen, backtick]) expect(violationsFor(asTs, src)).toEqual([]);
    expect(violationsFor(asTs, quotedIdentifier)).toEqual([`${asTs}:1: unclassified doMock call`]);
    expect(violationsFor(asTs, spaceBeforeQuote)).toEqual([`${asTs}:1: unclassified mock call`]);
    // In a .mjs file with no evaluator handle the same two forms lie wholly in inert string text.
    expect(violationsFor(UNLISTED, quotedIdentifier)).toEqual([]);
    expect(violationsFor(UNLISTED, spaceBeforeQuote)).toEqual([]);
    // Quoted text that holds a complete call ends after its closing parenthesis: it is classified
    // as code, at the start of a tagged template's text too.
    const quotedCall = "expect(src).toContain('" + REQ + "(" + q("../x.mjs") + ")');\n";
    const taggedCreate = "const t = String.raw`" + CR + "(" + IMP + ".meta.url)(" + q("../x.mjs") + ")`;\n";
    expect(violationsFor(asTs, quotedCall)).toEqual([`${asTs}:1: unclassified ${REQ} call`]);
    expect(violationsFor(asTs, taggedCreate)).toEqual([`${asTs}:1: unclassified ${CR} call`]);
  });

  it("flags importActual of an identifier computed from an import list or bound by a loop", () => {
    const keyed =
      PATH_HEADER +
      "for (const b of bindings) { const key = keyOf(b.spec, ROOT); const real = await " + VI + "importActual(key); }\n";
    const looped =
      PATH_HEADER +
      "for (const spec of [" + q("../x.mjs") + "]) { const abs = path.resolve(ROOT, spec); const real = await " +
      VI + "importActual(abs); }\n";
    const heavyLooped =
      PATH_HEADER + "for (const spec of [" + q(LANCE) + "]) { const real = await " + VI + "importActual(spec); }\n";
    expect(violationsFor(UNLISTED, keyed)).toEqual([`${UNLISTED}:4: unclassified importActual call`]);
    expect(violationsFor(UNLISTED, looped)).toEqual([`${UNLISTED}:4: unclassified importActual call`]);
    expect(violationsFor(UNLISTED, heavyLooped)).toEqual([`${UNLISTED}:4: unclassified importActual call`]);
  });

  it("flags a literal specifier that reaches into node_modules", () => {
    const pnpm = VI + "doUnmock(" + q("../../node_modules/.pnpm/left-pad@1.3.0/node_modules/left-pad/index.js") + ");\n";
    const heavy = VI + "doUnmock(" + q("../../node_modules/" + LANCE + "/dist/index.js") + ");\n";
    const repoFile = VI + "doUnmock(" + q("../../packages/rag/src/utils.mjs") + ");\n";
    expect(violationsFor(UNLISTED, pnpm)).toEqual([`${UNLISTED}:1: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, heavy)).toEqual([`${UNLISTED}: doUnmock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, repoFile)).toEqual([]);
  });

  it("flags a literal naming a heavy package word that is not a guarded specifier", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    const web = VI + "importActual(" + q("onnx" + "runtime-web") + ");\n";
    const shim = VI + "doUnmock(" + q("../../packages/rag/src/lance" + "db-shim.mjs") + ");\n";
    const quoted = "expect(src).toContain('" + VI + "mock(" + q("onnx" + "runtime-web") + "');\n";
    const onnx = VI + "importActual(" + q(ONNX) + ");\n";
    const onnxStub = VI + "mock(" + q(ONNX) + ", () => ({ InferenceSession: {} }));\n";
    const utils = VI + "importActual(" + q("../../packages/rag/src/utils.mjs") + ");\n";
    expect(violationsFor(UNLISTED, web)).toEqual([`${UNLISTED}:1: unclassified importActual call`]);
    expect(violationsFor(UNLISTED, shim)).toEqual([`${UNLISTED}:1: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, quoted)).toEqual([`${UNLISTED}:1: unclassified mock call`]);
    expect(violationsFor(UNLISTED, onnx)).toEqual([`${UNLISTED}: importActual of ${ONNX}`]);
    expect(violationsFor(listed, onnx)).toEqual([`${listed}: importActual of ${ONNX}`]);
    expect(violationsFor(UNLISTED, onnxStub)).toEqual([]);
    expect(violationsFor(UNLISTED, utils)).toEqual([]);
  });

  it("checks a relative or absolute literal as a built path, outside the repo or through a symlink into node_modules", () => {
    const link = path.join(REPO_ROOT, "tests", "unit", "linked-lance.mjs");
    const linkedFs = {
      existsSync: (p) => p === link || fs.existsSync(p),
      realpathSync: (p) =>
        p === link ? path.join(REPO_ROOT, "node_modules", "@lancedb", "lancedb", "dist", "index.js") : fs.realpathSync(p),
    };
    const viaLink = VI + "importActual(" + q("./linked-lance.mjs") + ");\n";
    const esmViaLink = IMP + " x from " + q("./linked-lance.mjs") + ";\n";
    const outside = VI + "doUnmock(" + q("../../../outside.mjs") + ");\n";
    const absoluteOutside = VI + "doUnmock(" + q(path.join(path.dirname(REPO_ROOT), "outside.mjs")) + ");\n";
    const absoluteInside = VI + "doUnmock(" + q(path.join(REPO_ROOT, "packages", "rag", "src", "utils.mjs")) + ");\n";
    expect(violationsFor(UNLISTED, viaLink, linkedFs)).toEqual([`${UNLISTED}:1: unclassified importActual call`]);
    expect(violationsFor(UNLISTED, esmViaLink, linkedFs)).toEqual([`${UNLISTED}:1: unclassified import from`]);
    expect(violationsFor(UNLISTED, viaLink)).toEqual([]);
    expect(violationsFor(UNLISTED, esmViaLink)).toEqual([]);
    expect(violationsFor(UNLISTED, outside)).toEqual([`${UNLISTED}:1: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, absoluteOutside)).toEqual([`${UNLISTED}:1: unclassified doUnmock call`]);
    expect(violationsFor(UNLISTED, absoluteInside)).toEqual([]);
  });

  it("flags require or createRequire loading a heavy package and classifies an ESM import of a guarded specifier", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    const header = IMP + " { " + CR + " } from " + q("node:module") + ";\n";
    const requireLance = "const db = " + REQ + "(" + q(LANCE) + ");\n";
    const createRequireXenova = header + "const t = " + CR + "(" + IMP + ".meta.url)(" + q(XENOVA) + ");\n";
    const requireOnnx = "const ort = " + REQ + "(" + q(ONNX) + ");\n";
    const esm = IMP + " { connect } from " + q(LANCE) + ";\nconst ort = await " + IMP + "(" + q(ONNX) + ");\n";
    const requireFs = "const fs = " + REQ + "(" + q("node:fs") + ");\n";
    const createRequireFs = header + "const fs = " + CR + "(" + IMP + ".meta.url)(" + q("node:fs") + ");\n";
    expect(violationsFor(UNLISTED, requireLance)).toEqual([`${UNLISTED}: require of ${LANCE}`]);
    expect(violationsFor(listed, requireLance)).toEqual([`${listed}: require of ${LANCE}`]);
    expect(violationsFor(UNLISTED, createRequireXenova)).toEqual([`${UNLISTED}: require of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, requireOnnx)).toEqual([`${UNLISTED}: require of ${ONNX}`]);
    expect(violationsFor(UNLISTED, esm)).toEqual([]);
    expect(violationsFor(listed, esm)).toEqual([]);
    expect(violationsFor(UNLISTED, requireFs)).toEqual([]);
    expect(violationsFor(UNLISTED, createRequireFs)).toEqual([]);
  });

  it("flags an import of a file inside a heavy package other than its entry point", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    const deepStatic = IMP + " { connect } from " + q(LANCE + "/dist/index.js") + ";\n";
    const deepDynamic = "const p = await " + IMP + "(" + q(XENOVA + "/src/pipelines.js") + ");\n";
    const deepExport = "ex" + "port { pipeline } from " + q(XENOVA + "/src/pipelines.js") + ";\n";
    const viaNodeModules = IMP + " ort from " + q("../../node_modules/" + ONNX + "/dist/index.js") + ";\n";
    const otherWord = IMP + " ort from " + q("onnx" + "runtime-web") + ";\n";
    const entry = IMP + " { pipeline } from " + q(XENOVA) + ";\n";
    expect(violationsFor(UNLISTED, deepStatic)).toEqual([`${UNLISTED}: import of ${LANCE}`]);
    expect(violationsFor(listed, deepStatic)).toEqual([`${listed}: import of ${LANCE}`]);
    expect(violationsFor(UNLISTED, deepDynamic)).toEqual([`${UNLISTED}: import of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, deepExport)).toEqual([`${UNLISTED}: import of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, viaNodeModules)).toEqual([`${UNLISTED}: import of ${ONNX}`]);
    expect(violationsFor(UNLISTED, otherWord)).toEqual([`${UNLISTED}:1: unclassified import from`]);
    expect(violationsFor(UNLISTED, entry)).toEqual([]);
  });

  it("flags a createRequire that is renamed, stored or not called with import.meta.url", () => {
    const header = IMP + " { " + CR + " } from " + q("node:module") + ";\n";
    const renamed = IMP + " { " + CR + " as cr } from " + q("node:module") + ";\n";
    const stored = header + "const req = " + CR + "(" + IMP + ".meta.url);\n";
    const passed = header + "load(" + CR + ");\n";
    const otherBase = header + "const fsx = " + CR + "(someUrl)(" + q("node:fs") + ");\n";
    const direct = header + "const fsx = " + CR + "(" + IMP + ".meta.url)(" + q("node:fs") + ");\n";
    const nested =
      header + IMP + " { fileURLToPath } from " + q("node:url") + ";\n" +
      "const fsx = " + CR + "(fileURLToPath(" + IMP + ".meta.url))(" + q("node:fs") + ");\n";
    const prose = " * the " + CR + " argument may hold one level of parentheses\n";
    expect(violationsFor(UNLISTED, renamed)).toEqual([`${UNLISTED}:1: unclassified ${CR} value`]);
    expect(violationsFor(UNLISTED, stored)).toEqual([`${UNLISTED}:2: unclassified ${CR} call`]);
    expect(violationsFor(UNLISTED, passed)).toEqual([`${UNLISTED}:2: unclassified ${CR} value`]);
    expect(violationsFor(UNLISTED, otherBase)).toEqual([`${UNLISTED}:2: unclassified ${CR} call`]);
    expect(violationsFor(UNLISTED, direct)).toEqual([]);
    expect(violationsFor(UNLISTED, nested)).toEqual([]);
    expect(violationsFor(UNLISTED, prose)).toEqual([]);
  });

  it("flags a require of a value it cannot resolve", () => {
    const computed = "const m = " + REQ + "(name);\n";
    const concat = "const m = " + REQ + "(" + q("@lancedb") + " + " + q("/lancedb") + ");\n";
    const bound = "const SPEC = " + q("node:fs") + ";\nconst m = " + REQ + "(SPEC);\n";
    const empty = "const m = " + REQ + "();\n";
    const quoted = "expect(src).toContain('" + REQ + "(');\n";
    expect(violationsFor(UNLISTED, computed)).toEqual([`${UNLISTED}:1: unclassified require call`]);
    expect(violationsFor(UNLISTED, concat)).toEqual([`${UNLISTED}:1: unclassified require call`]);
    expect(violationsFor(UNLISTED, bound)).toEqual([]);
    expect(violationsFor(UNLISTED, empty)).toEqual([]);
    expect(violationsFor(UNLISTED, quoted)).toEqual([]);
  });

  it("flags the vitest helper object when renamed, stored, passed or reached through a namespace, default or re-exported vitest module", () => {
    const named = IMP + " { describe, " + V + " } from " + q(VITEST) + ";\n" + V + ".fn();\n";
    const renamed = IMP + " { " + V + " as v } from " + q(VITEST) + ";\n";
    const namespace = IMP + " * as vt from " + q(VITEST) + ";\n";
    const fallback = IMP + " vt from " + q(VITEST) + ";\n";
    const sideEffect = IMP + " " + q(VITEST) + ";\n";
    const reexport = "ex" + "port { " + V + " } from " + q(VITEST) + ";\n";
    const dynamic = "const vt = await " + IMP + "(" + q(VITEST) + ");\n";
    const required = "const vt = " + REQ + "(" + q(VITEST) + ");\n";
    const passed = named + "helper(" + V + ");\n";
    const stored = named + "const { doUnmock } = " + V + ";\n";
    const member = named + "const x = vt." + V + ";\n";
    const prose = named + " * " + V + " fake timers drive the race\n";
    const quoted = named + "expect(src).toContain(" + q(V + " member") + ");\n";
    const vitestImport = `unclassified ${VITEST} ${IMP}`;
    expect(violationsFor(UNLISTED, named)).toEqual([]);
    expect(violationsFor(UNLISTED, renamed)).toEqual([`${UNLISTED}:1: unclassified ${VI_VALUE}`]);
    expect(violationsFor(UNLISTED, namespace)).toEqual([`${UNLISTED}:1: ${vitestImport}`]);
    expect(violationsFor(UNLISTED, fallback)).toEqual([`${UNLISTED}:1: ${vitestImport}`]);
    expect(violationsFor(UNLISTED, sideEffect)).toEqual([`${UNLISTED}:1: ${vitestImport}`]);
    expect(violationsFor(UNLISTED, reexport)).toEqual([`${UNLISTED}:1: ${vitestImport}`, `${UNLISTED}:1: unclassified ${VI_VALUE}`]);
    expect(violationsFor(UNLISTED, dynamic)).toEqual([`${UNLISTED}:1: ${vitestImport}`]);
    expect(violationsFor(UNLISTED, required)).toEqual([`${UNLISTED}:1: ${vitestImport}`]);
    expect(violationsFor(UNLISTED, passed)).toEqual([`${UNLISTED}:3: unclassified ${VI_VALUE}`]);
    expect(violationsFor(UNLISTED, stored)).toEqual([`${UNLISTED}:3: unclassified ${VI_VALUE}`]);
    expect(violationsFor(UNLISTED, member)).toEqual([`${UNLISTED}:3: unclassified ${VI_VALUE}`]);
    expect(violationsFor(UNLISTED, prose)).toEqual([]);
    expect(violationsFor(UNLISTED, quoted)).toEqual([]);
  });

  it("flags a scanned vitest helper member that is read, stored, passed or used as a template tag instead of called", () => {
    const read = "const calls = " + VI + "mock.mock;\n";
    const stored = "const unmock = " + VI + "doUnmock;\n";
    const passed = "register(" + VI + "importActual);\n";
    const tagged = VI + "unmock`" + LANCE + "`;\n";
    const called = VI + "importMock(" + q("../../packages/rag/src/utils.mjs") + ");\n";
    const doc = " * no " + VI + "mock call and no spawn\n";
    expect(violationsFor(UNLISTED, read)).toEqual([`${UNLISTED}:1: unclassified ${VI_MEMBER_VALUE}`]);
    expect(violationsFor(UNLISTED, stored)).toEqual([`${UNLISTED}:1: unclassified ${VI_MEMBER_VALUE}`]);
    expect(violationsFor(UNLISTED, passed)).toEqual([`${UNLISTED}:1: unclassified ${VI_MEMBER_VALUE}`]);
    expect(violationsFor(UNLISTED, tagged)).toEqual([`${UNLISTED}:1: unclassified ${VI_MEMBER_VALUE}`]);
    expect(violationsFor(UNLISTED, called)).toEqual([]);
    expect(violationsFor(UNLISTED, doc)).toEqual([]);
  });

  it("flags importMock of a heavy package as an escape", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    const mockXenova = "const m = await " + VI + "importMock(" + q(XENOVA) + ");\n";
    const mockLance = "const m = await " + VI + "importMock(" + q(LANCE) + ");\n";
    expect(violationsFor(UNLISTED, mockXenova)).toEqual([`${UNLISTED}: importMock of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, mockLance)).toEqual([`${UNLISTED}: importMock of ${LANCE}`]);
    expect(violationsFor(listed, mockLance)).toEqual([]);
  });

  it("classifies a require or createRequire call only when it loads a Node builtin", () => {
    const header = IMP + " { " + CR + " } from " + q("node:module") + ";\n";
    const repoPath =
      "const { checkOpMatch } = " + REQ + "(" + q("../../packages/mcp-rks/src/server/plan-quality.mjs") + ");\n";
    const barePackage = "const rag = " + REQ + "(" + q("@routekit/rag") + ");\n";
    const unknownBuiltin = "const x = " + REQ + "(" + q("node:no-such-builtin") + ");\n";
    const built =
      PATH_HEADER + "const P = path.join(ROOT, " + q("packages/rag/src/utils.mjs") + ");\n" + "const u = " + REQ + "(P);\n";
    const createRequireRepo = header + "const h = " + CR + "(" + IMP + ".meta.url)(" + q("./helper.mjs") + ");\n";
    const builtins =
      "const fs = " + REQ + "(" + q("node:fs") + ");\n" +
      "const cp = " + REQ + "(" + q("child_process") + ");\n" +
      "const fsp = " + REQ + "(" + q("fs/promises") + ");\n";
    const createRequireBuiltin = header + "const cp = " + CR + "(" + IMP + ".meta.url)(" + q("child_process") + ");\n";
    const quoted = "expect(src).toContain('" + REQ + "(" + q("../x.mjs") + "');\n";
    expect(violationsFor(UNLISTED, repoPath)).toEqual([`${UNLISTED}:1: unclassified require call`]);
    expect(violationsFor(UNLISTED, barePackage)).toEqual([`${UNLISTED}:1: unclassified require call`]);
    expect(violationsFor(UNLISTED, unknownBuiltin)).toEqual([`${UNLISTED}:1: unclassified require call`]);
    expect(violationsFor(UNLISTED, built)).toEqual([`${UNLISTED}:5: unclassified require call`]);
    expect(violationsFor(UNLISTED, createRequireRepo)).toEqual([`${UNLISTED}:2: unclassified ${CR} call`]);
    expect(scan(repoPath).loads).toEqual([]);
    expect(violationsFor(UNLISTED, builtins)).toEqual([]);
    expect(violationsFor(UNLISTED, createRequireBuiltin)).toEqual([]);
    expect(violationsFor(UNLISTED, quoted)).toEqual([]);
  });

  it("flags a guarded package mocked with a factory that loads a module or cannot be walked to its close", () => {
    const listed = UNIT_TIER_HEAVY_MODULE_OPT_OUTS[0];
    const header = IMP + " { " + CR + " } from " + q("node:module") + ";\n";
    const selfImport = VI + "mock(" + q(LANCE) + ", async () => ({ ...(await " + IMP + "(" + q(LANCE) + ")) }));\n";
    const graphImport =
      VI + "mock(" + q(XENOVA) + ", async () => ({ ...(await " + IMP + "(" +
      q("../../packages/rag/src/embedding-pipeline.mjs") + ")) }));\n";
    const required = VI + "doMock(" + q(ONNX) + ", () => " + REQ + "(" + q("node:fs") + "));\n";
    const actual =
      VI + "mock(" + q(LANCE) + ", async () => ({ ...(await " + VI + "importActual(" +
      q("../../packages/rag/src/utils.mjs") + ")) }));\n";
    const created = header + VI + "mock(" + q(LANCE) + ", () => " + CR + "(" + IMP + ".meta.url)(" + q("node:fs") + "));\n";
    const template = VI + "mock(" + q(LANCE) + ", () => ({ name: `x` }));\n";
    const slash = VI + "mock(" + q(LANCE) + ", () => ({ half: 1 / 2 }));\n";
    const unclosed = VI + "mock(" + q(LANCE) + ", () => ({ connect: () => null })\n";
    const inert =
      VI + "mock(" + q(LANCE) + ", () => ({\n" +
      "  // a ) paren inside a comment\n" +
      "  connect: " + VI + "fn(() => " + q("x)") + "),\n" +
      "}));\n";
    const loaderAfterClose =
      VI + "mock(" + q(LANCE) + ", () => ({ connect: () => null }));\n" +
      "const u = await " + IMP + "(" + q("../../packages/rag/src/utils.mjs") + ");\n";
    expect(violationsFor(UNLISTED, selfImport)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, graphImport)).toEqual([`${UNLISTED}: mock of ${XENOVA}`]);
    expect(violationsFor(UNLISTED, required)).toEqual([`${UNLISTED}: doMock of ${ONNX}`]);
    expect(violationsFor(listed, required)).toEqual([`${listed}: doMock of ${ONNX}`]);
    expect(violationsFor(UNLISTED, actual)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(listed, actual)).toEqual([]);
    expect(violationsFor(UNLISTED, created)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, template)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, slash)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, unclosed)).toEqual([`${UNLISTED}: mock of ${LANCE}`]);
    expect(violationsFor(UNLISTED, inert)).toEqual([]);
    expect(violationsFor(UNLISTED, loaderAfterClose)).toEqual([]);
  });

  it("scans the non-test modules the unit tier imports", () => {
    const files = scannedFiles();
    for (const rel of [
      "tests/setup.mjs",
      GUARD,
      "tests/_helpers/server-source.mjs",
      "tests/_helpers/with-temp-dir.mjs",
      "tests/helpers/tmp.mjs",
    ]) {
      expect(files, rel).toContain(rel);
    }
    expect(files.filter((rel) => !rel.startsWith("tests/"))).toEqual([]);
    const tmpImport = IMP + " { TEMP_BASE } from " + q("../helpers/tmp.mjs") + ";\n";
    expect(scan(tmpImport, "tests/_helpers/with-temp-dir.mjs").loads).toEqual([
      path.join(REPO_ROOT, "tests", "helpers", "tmp.mjs"),
    ]);
  });
});

describe("rewritten rag tools mock comments", () => {
  it("no comment file keeps a replaced false claim and each names the unit-tier guard", () => {
    expect(Object.keys(REPLACED_COMMENTS)).toHaveLength(7);
    for (const [rel, lines] of Object.entries(REPLACED_COMMENTS)) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      for (const line of lines) expect(src, `${rel} still holds: ${line}`).not.toContain(line);
      expect(src, rel).toContain("tests/_helpers/unit-heavy-module-guard.mjs");
    }
  });
});

describe("rewritten setup-infra header", () => {
  it("drops the false setupFiles and afterEach claims and states that setupFiles mocks intercept test imports", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "tests/unit/setup-infra.test.mjs"), "utf8");
    expect(src).not.toContain(" * NOTE: vi.mock() in setupFiles does not intercept module imports in Vitest 2.1.9");
    expect(src).not.toContain(" * (no hoist transform applies to setupFiles). Per-file vi.mock() remains required.");
    expect(src).not.toContain(" *   2. afterEach telemetry guard — cleans up accidental disk writes");
    expect(src).toContain("a vi.mock() in a setupFiles module DOES intercept the imports of every test file");
  });
});
