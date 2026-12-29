/**
 * backlog.fix.phase-write-follows-phase-machine
 *
 * The phase check for every caller-facing note write: the dendron_update_field and
 * dendron_update_fields MCP handlers, the dendron agent's dendron_update_field (the route the same
 * tool takes without a governor token), the research agent's dendron_update_field, and the note
 * creates (the dendron_create_note handler, its token-less route executeDendronCreateNoteVerbatim in
 * server.mjs, and the dendron agent's dendron_create).
 *
 * Internal writers that reset a phase on purpose call updateField directly and never reach this
 * module. rks_arch_verdict writes through writeNoteRaw and never reaches it either.
 *
 * Every unknown refuses: an unreadable note, unparseable frontmatter, a stored phase that is not a
 * string, or a phase key that is present but null or empty is a refusal, never an allowance. A
 * phase value that is not a string is refused before the note is read. Nothing here writes.
 * (backlog.fix.phase-write-guard-refuses-empty-stored-phase)
 */
import fs from "node:fs";
import { parseFrontmatter } from "./frontmatter.mjs";
import { PHASE_MACHINE, checkPhaseWrite } from "../workflow/phases.mjs";

function refusal(fields) {
  return { ok: false, error: "phase_write_refused", writeOk: false, commitOk: false, ...fields };
}

/**
 * The phase a write would replace, read the way updateField reads it: the first frontmatter block's
 * phase, else the phase in a second block at the top of the body (updateField merges that block in),
 * else PHASE_MACHINE.start for a note with no phase.
 */
export function readCurrentPhase(raw) {
  let parsed;
  try {
    parsed = parseFrontmatter(String(raw));
  } catch (err) {
    return { ok: false, reason: "frontmatter_unparseable", detail: err?.message || String(err) };
  }
  if (!parsed) return { ok: false, reason: "frontmatter_unparseable", detail: "parseFrontmatter returned nothing" };
  const data = parsed.data || {};
  let phase = Object.hasOwn(data, "phase") ? data.phase : undefined;
  if (phase === undefined) {
    const bodyTrimmed = String(parsed.content || "").trim();
    if (bodyTrimmed.startsWith("---")) {
      let second;
      try {
        second = parseFrontmatter(bodyTrimmed);
      } catch (err) {
        return { ok: false, reason: "frontmatter_unparseable", detail: err?.message || String(err) };
      }
      if (second && second.data && Object.hasOwn(second.data, "phase")) phase = second.data.phase;
    }
  }
  if (phase === undefined) return { ok: true, phase: PHASE_MACHINE.start };
  // backlog.fix.phase-write-guard-refuses-empty-stored-phase: a phase key that is present but null
  // or empty is not a note with no phase. Its state is unknown, so it is refused like any other.
  if (phase === null || phase === "") {
    return { ok: false, reason: "phase_empty", detail: `the stored phase is ${phase === null ? "null" : "an empty string"}, not a phase name` };
  }
  if (typeof phase !== "string") {
    return { ok: false, reason: "phase_not_a_string", detail: `the stored phase is a ${Array.isArray(phase) ? "list" : typeof phase}, not a phase name` };
  }
  return { ok: true, phase };
}

/** Refusal for a caller-facing write of toPhase onto the note at notePath, or null when allowed. */
export function phaseWriteRefusal({ notePath, toPhase, tool }) {
  // backlog.fix.phase-write-guard-refuses-empty-stored-phase: a phase value that is not a string is
  // refused under its own reason, before the note is read, so the refusal says what was wrong
  // instead of "Invalid phase" with the value stringified.
  if (typeof toPhase !== "string") {
    const kind = toPhase === null ? "null" : Array.isArray(toPhase) ? "list" : typeof toPhase;
    return refusal({ reason: "phase_value_not_a_string", tool, toPhase, message: `A phase value must be a phase name (a string); this write supplies a ${kind}. Nothing was written.` });
  }
  let raw;
  try {
    raw = fs.readFileSync(notePath, "utf8");
  } catch (err) {
    return refusal({ reason: "note_unreadable", tool, toPhase, message: `The note could not be read, so its current phase is unknown and the phase write is refused: ${err?.message || String(err)}. Nothing was written.` });
  }
  const current = readCurrentPhase(raw);
  if (!current.ok) {
    return refusal({ reason: current.reason, tool, toPhase, message: `The note's current phase could not be read (${current.detail}), so the phase write is refused. Nothing was written.` });
  }
  const check = checkPhaseWrite(current.phase, toPhase);
  if (check.allowed) return null;
  return refusal({ reason: check.reason, tool, fromPhase: current.phase, toPhase, allowedNext: check.allowedNext, message: `${check.message} Nothing was written.` });
}

/** Refusal for a create whose frontmatter carries a phase other than PHASE_MACHINE.start, or null. */
export function createPhaseRefusal({ frontmatter, tool }) {
  if (!frontmatter || typeof frontmatter !== "object" || !Object.hasOwn(frontmatter, "phase")) return null;
  const phase = frontmatter.phase;
  if (phase === PHASE_MACHINE.start) return null;
  return refusal({
    reason: "create_phase_not_start",
    tool,
    toPhase: phase,
    message: `A new note may only start at phase '${PHASE_MACHINE.start}'; its frontmatter asks for '${String(phase)}'. Create it without a phase, or at '${PHASE_MACHINE.start}', and move it through the phase machine. Nothing was written.`,
  });
}
