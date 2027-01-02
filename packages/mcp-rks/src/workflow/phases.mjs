/**
 * Single source of truth for story phase definitions.
 *
 * Story 1 (backlog.feat.phase-machine-foundation) introduces the PHASE_MACHINE
 * declarative source. VALID_PHASES, TRANSITION_GRAPH, OPERATION_TRANSITIONS,
 * and PLANNABLE_PHASES are now DERIVED from PHASE_MACHINE — no hand-authored
 * duplicates. Future production-writer migrations follow in Stories 2-9.
 *
 * See notes/canon.phase-state-machine.md for the lifecycle contract.
 */

// The plan row's `from`, written once: the row's own gate check reads it, and
// PLANNABLE_PHASES (below) is derived from the row. See
// backlog.feat.phase-machine-retire-second-encodings.
const PLAN_FROM = ["ready", "arch-approved", "planned", "executed"];

/**
 * The declarative source-of-truth for the rks phase state machine.
 *
 * Adding a transition? Add an entry to `transitions`. Every non-manual
 * transition MUST declare either a non-empty `gates: [...]` array or
 * `gateless: true`. Manual transitions (`manual: true`) are reverse-edge
 * recovery paths — they contribute edges to the graph but are excluded
 * from operations and gate validation.
 */
export const PHASE_MACHINE = {
  // Order intentionally matches today's VALID_PHASES so the existing
  // order-sensitive phases.spec.mjs assertion at line ~14 continues to pass.
  // R1.1 (backlog.feat.phase-machine-add-executing-phase) inserted `executing`
  // between `arch-approved` and `planned` as the first additive step toward
  // the v2 model per notes/research.2026.06.10.phase-machine-redesign.md §6.5.
  // `executing` represents "work-in-flight": code is being actively written
  // (an off-rail session is open, or a feature branch is being edited).
  // No v1 phases were removed — `planned` and `implemented` remain.
  // R1.2 (backlog.feat.phase-machine-add-committed-phase-and-2branch-ops)
  // inserted `committed` between `executed` and `implemented`. `committed` is
  // the 3-branch state where code has been merged into the local dev trunk
  // (feature branch retired) but is not yet on remote staging. v1 phases
  // `planned` and `implemented` remain — R1.4 retires them after R8 migrates
  // in-flight stories. Per paper v1.3 §6.5.
  // R1.4 (backlog.feat.phase-machine-r1-4-retire-implemented-phase): removed
  // `implemented` from the v2 state set. The v1 implemented phase was a
  // redundant archival flag (the filename prefix backlog.z_implemented.* is
  // the actual archival marker per paper §3). R8 backfilled all in-flight
  // stories before this retirement.
  states: [
    "draft",
    "ready",
    "arch-approved",
    "executing",
    "planned",
    "executed",
    "committed",
    "integrated",
    "released",
    // Terminal retirement phase for a parent story decomposed into children. The planner gate
    // (planner.mjs) excludes it from plan/build (story_decomposed). The decompose handler writes
    // this phase, so it must be in VALID_PHASES or the updateField guard rejects it
    // (was: mcp.tool.failed "Invalid phase 'decomposed'"). See backlog.fix.decompose-invalid-phase-decomposed.
    "decomposed",
  ],
  start: "draft",
  terminal: ["released", "decomposed"],
  transitions: [
    {
      name: "qa",
      from: ["draft"],
      to: "ready",
      gates: [{
        id: "has_target_files",
        message: "Story must have targetFiles defined",
        check: (story) => Array.isArray(story.targetFiles) && story.targetFiles.length > 0,
      }],
    },
    {
      name: "arch",
      from: ["ready"],
      to: "arch-approved",
      gateless: true, // GAP-7 follow-up: gate definition deferred to Story 6
    },
    {
      // Decompose retires a parent into the terminal `decomposed` phase (its children carry the
      // work). gateless:true is REQUIRED — deriveGates throws at module load for any row lacking
      // gates/gateless. See backlog.fix.decompose-invalid-phase-decomposed.
      name: "decompose",
      from: ["ready", "arch-approved"],
      to: "decomposed",
      gateless: true,
    },
    // R1.1 additive: v2 work-in-flight transitions. exec_start enters the
    // `executing` phase (off-rail session opened, or feature branch active);
    // exec_end exits to `executed` (code committed somewhere recoverable).
    // These coexist with v1's plan/exec operations — R1.3 migrates the
    // production writers later. See research.2026.06.10.phase-machine-redesign §6.5.
    {
      name: "exec_start",
      from: ["arch-approved"],
      to: "executing",
      gateless: true, // R1.1: gate definition deferred to a later story
    },
    {
      name: "exec_end",
      from: ["executing"],
      to: "executed",
      gateless: true, // R1.1: gate definition deferred to a later story
    },
    // R1.2 additive: complete the v2 operation graph. 3-branch flow uses
    // commit (local-dev merge) + promote (push to staging). 2-branch flow
    // uses guardrails_off (open session) + guardrails_on.commit (off-rail
    // commit checkpoint) + guardrails_on.merge (staging push). Decision D
    // Option 3 per paper §3.4: 3-branch and 2-branch are SEPARATE transition
    // rows even when they share the same from→to edge (arch-approved→executing,
    // executing→executed, executed→integrated). All gateless, so the GATES
    // map collisions collapse to the same [] value (harmless).
    {
      name: "commit",
      from: ["executed"],
      to: "committed",
      gateless: true, // R1.2: 3-branch local-dev merge; gate deferred
    },
    {
      name: "promote",
      from: ["committed"],
      to: "integrated",
      gateless: true, // R1.2: 3-branch staging push; gate deferred
    },
    {
      name: "guardrails_off",
      from: ["arch-approved"],
      to: "executing",
      gateless: true, // R1.2: 2-branch session-open; Decision D shared edge with exec_start
    },
    {
      name: "guardrails_on.commit",
      from: ["executing"],
      to: "executed",
      gateless: true, // R1.2: 2-branch atomic-shipping commit checkpoint
    },
    {
      name: "guardrails_on.merge",
      from: ["executed"],
      to: "integrated",
      gateless: true, // R1.2: 2-branch atomic-shipping staging push
    },
    {
      // plan.from preserves today's PLANNABLE_PHASES (4 phases supporting re-plan
      // from planned/executed) PLUS the new arch-approved entry per canon design.
      // PLANNABLE_PHASES is preserved as a derived alias of this array below.
      name: "plan",
      from: PLAN_FROM,
      to: "planned",
      gates: [{
        id: "phase_is_plannable",
        message: 'Story phase must be plannable (ready, arch-approved, planned, or executed)',
        check: (story) => PLAN_FROM.includes(story.phase),
      }],
    },
    {
      name: "exec",
      from: ["planned"],
      to: "executed",
      gates: [{
        id: "phase_is_planned",
        message: 'Story phase must be "planned"',
        check: (story) => story.phase === "planned",
      }],
    },
    {
      name: "ship",
      from: ["executed"],
      to: "integrated",
      gateless: true, // GAP-8 follow-up: gate definition deferred to Story 6
    },
    // R1.4: cycle_complete transition row removed. The v1 operation wrote
    // integrated → implemented; in the v2 model `implemented` no longer exists,
    // so the transition row has no target. The cycle-complete agent's status
    // field write (status: "implemented") is preserved (it's a workflow flag,
    // not a phase machine concern). The MCP tool rks_cycle_complete continues
    // to exist as a pure git-cleanup operation (no phase write).
    {
      // R1.3-followup: release.from migrated to ["integrated"]. The v2 model
      // collapses implemented into integrated; see paper §6 Option A.
      // R1.4 removed the now-unreachable implemented state.
      name: "release",
      from: ["integrated"],
      to: "released",
      gateless: true, // GAP-8 follow-up: gate definition deferred to Story 6
    },
    // Reverse edges — manual recovery, no operation. Documented in Story 9 (GAP-10).
    { name: "reset_to_draft", from: ["ready"], to: "draft", manual: true },
    { name: "reset_to_ready", from: ["arch-approved", "planned", "executed"], to: "ready", manual: true },
    // R1.4: reset_to_integrated manual edge removed. It existed only to provide
    // the R8 backfill path for in-flight stories at phase=implemented; with R8
    // shipped and `implemented` retired from states, the edge has no purpose.
  ],

  // Recovery edges written by raw `updateField(..., "phase", ...)` callers, NOT by
  // advancePhase. Deliberately kept OUT of `transitions`: TRANSITION_GRAPH is derived from
  // every transition row (manual ones included) and advancePhase validates only
  // currentPhase → expected.to against that graph, so a row here would let the `arch`
  // operation succeed from planned/executing/executed. Declared so the raw writers
  // (exec-start re-plan reset, resetStalePhaseToArchApproved, exec-abort stranded reset,
  // plan-ready stale-executing self-heal) have one definition to be checked against.
  // See backlog.feat.phase-machine-retire-second-encodings.
  recoveryEdges: [
    { name: "reset_to_arch_approved", from: ["planned", "executing", "executed"], to: "arch-approved" },
    // Written by refine apply when the story is not approved as it now reads: it needs a new /arch.
    { name: "return_to_ready_for_review", from: ["planned", "executing", "executed"], to: "ready" },
    // backlog.fix.phase-repair-archives-shipped-story-reset-to-ready: written only by rks_phase_repair
    // (repairShippedStoryFromRecoveryPhase) on a line-exact `Story: <id>` trailer commit reachable from the
    // integration branch. A recovery edge, NOT a transitions row: a ready -> integrated row would enter
    // TRANSITION_GRAPH and let ship / promote / guardrails_on.merge succeed from ready through advancePhase.
    { name: "shipped_story_repair", from: ["ready"], to: "integrated" },
  ],

  // Post-integration phases no exec_start may rewrite (decideExecStartAction rejects them).
  immutable: ["integrated", "released"],

  // R1.3 (backlog.feat.phase-machine-add-legacy-op-aliases-and-migrate-safe-writers):
  // forward alias map from v1 operation names to v2 equivalents. Used by the
  // EXPORTED `resolveOperation` helper in auto-phase.mjs. NOT wired into
  // advancePhase yet — advancePhase continues to look up operation directly in
  // OPERATION_TRANSITIONS, which still has all v1 op names. R1.3e wires
  // resolveOperation in (and migrates rks_plan, which is the cascade-risky one).
  //
  // Each entry maps a v1 op name to its closest v2 equivalent that preserves
  // the v1 phase outcome:
  //   plan           → exec_start          (legacy: planned   | v2: executing)
  //   exec           → exec_end            (legacy: executed  | v2: executed   — IDENTICAL)
  //   ship           → guardrails_on.merge (legacy: integrated| v2: integrated — IDENTICAL)
  //   cycle_complete → guardrails_on.merge (legacy: implemented| v2: integrated)
  //
  // The plan and cycle_complete entries DO change phase outcomes when wired in;
  // R1.3e and R1.3f are the stories that take that step. Until then, the map
  // is passive data — resolveOperation is exported for future use only.
  // R1.3f: dropped `cycle_complete: "guardrails_on.merge"` (Option A from
  // research.2026.06.13.integrated-implemented-released-arc.md §4). The entry
  // was dead code — `cycle_complete` is also an OPERATION_TRANSITIONS key, so
  // resolveOperation always returned it unchanged via the v2 lookup. The map
  // shape went from incoherent (cycle_complete v1: integrated→implemented;
  // v2: executed→integrated) to clean (plan, exec, ship only).
  legacyAcceptedOperations: {
    plan: "exec_start",
    exec: "exec_end",
    ship: "guardrails_on.merge",
  },
};

/**
 * Derive { from: [to, ...] } graph from PHASE_MACHINE.transitions.
 * Manual transitions ARE included — they contribute reverse edges.
 * Terminal states map to [] unless a transition explicitly adds an outgoing edge.
 */
export function deriveTransitionGraph(machine) {
  const graph = Object.fromEntries(machine.states.map((s) => [s, []]));
  for (const t of machine.transitions) {
    for (const from of t.from) {
      if (!graph[from].includes(t.to)) {
        graph[from].push(t.to);
      }
    }
  }
  return graph;
}

/**
 * Derive { operationName: { from: [...], to } } from PHASE_MACHINE.transitions.
 * Manual transitions are EXCLUDED — they have no operation.
 */
export function deriveOperationTransitions(machine) {
  const ops = {};
  for (const t of machine.transitions) {
    if (t.manual) continue;
    ops[t.name] = { from: [...t.from], to: t.to };
  }
  return ops;
}

/**
 * Load-time validation of the machine fields that no derivation consumes structurally:
 * every recovery edge and immutable entry must name a declared state. Throws on the
 * first violation. (Transition rows are validated by deriveGates in state-machine.mjs.)
 */
export function validatePhaseMachine(machine) {
  const states = new Set(machine.states);
  for (const edge of machine.recoveryEdges || []) {
    for (const from of edge.from) {
      if (!states.has(from)) {
        throw new Error(`PHASE_MACHINE recovery edge "${edge.name}" names undeclared from-state "${from}"`);
      }
    }
    if (!states.has(edge.to)) {
      throw new Error(`PHASE_MACHINE recovery edge "${edge.name}" names undeclared to-state "${edge.to}"`);
    }
  }
  for (const phase of machine.immutable || []) {
    if (!states.has(phase)) {
      throw new Error(`PHASE_MACHINE immutable entry names undeclared state "${phase}"`);
    }
  }
}

validatePhaseMachine(PHASE_MACHINE);

// ── Derived exports — every existing export name preserved ────────────
export const VALID_PHASES = PHASE_MACHINE.states;
export const TRANSITION_GRAPH = deriveTransitionGraph(PHASE_MACHINE);
export const OPERATION_TRANSITIONS = deriveOperationTransitions(PHASE_MACHINE);

// backlog.fix.phase-write-follows-phase-machine: the phases a caller-facing note write
// (dendron_update_field, dendron_update_fields, the dendron and research agents) may move a note
// INTO. Every other phase belongs to the tool that runs that step: arch-approved to rks_arch_verdict,
// executing to guardrails-off and plan, planned and executed to plan and exec, and the post-execute
// phases to ship and release. Internal writers call updateField directly and never meet this check.
export const CALLER_WRITABLE_PHASES = Object.freeze(["draft", "ready", "decomposed"]);
const ARCH_VERDICT_PHASE = PHASE_MACHINE.transitions.find((t) => t.name === "arch").to;

function callerNextPhases(fromPhase) {
  const graph = Object.hasOwn(TRANSITION_GRAPH, fromPhase) ? TRANSITION_GRAPH[fromPhase] : [];
  const recovery = PHASE_MACHINE.recoveryEdges.filter((e) => e.from.includes(fromPhase)).map((e) => e.to);
  return [...new Set([...graph, ...recovery])].filter((p) => CALLER_WRITABLE_PHASES.includes(p));
}

/**
 * Whether a caller-facing write may move a note from fromPhase to toPhase.
 * Order: an unknown name; then arch-approved, refused from every phase including itself; then a
 * tool-owned phase, refused even on a phase machine edge; then a same-phase write; then the phase
 * machine's edges (TRANSITION_GRAPH plus recoveryEdges) into a caller-writable phase.
 * @returns {{ allowed: boolean, reason: string, fromPhase: string, toPhase: unknown, allowedNext: string[], message: string }}
 */
export function checkPhaseWrite(fromPhase, toPhase) {
  const allowedNext = callerNextPhases(fromPhase);
  const nextText = allowedNext.length > 0 ? allowedNext.join(", ") : "none";
  const base = { fromPhase, toPhase, allowedNext };
  if (typeof toPhase !== "string" || !PHASE_MACHINE.states.includes(toPhase)) {
    return { ...base, allowed: false, reason: "unknown_phase", message: `Invalid phase '${String(toPhase)}'. Valid phases: ${PHASE_MACHINE.states.join(", ")}.` };
  }
  if (toPhase === ARCH_VERDICT_PHASE) {
    return { ...base, allowed: false, reason: "arch_verdict_only", message: `Phase '${toPhase}' is written only by rks_arch_verdict, never by a direct field write (asked: '${fromPhase}' to '${toPhase}'). Phases allowed next from '${fromPhase}': ${nextText}.` };
  }
  if (!CALLER_WRITABLE_PHASES.includes(toPhase)) {
    return { ...base, allowed: false, reason: "tool_owned_phase", message: `Phase '${toPhase}' is written only by the tool that runs that step, never by a direct field write (asked: '${fromPhase}' to '${toPhase}'). Phases allowed next from '${fromPhase}': ${nextText}.` };
  }
  if (toPhase === fromPhase) {
    return { ...base, allowed: true, reason: "same_phase", message: `'${fromPhase}' to '${toPhase}' changes nothing.` };
  }
  if (allowedNext.includes(toPhase)) {
    return { ...base, allowed: true, reason: "phase_machine_edge", message: `'${fromPhase}' to '${toPhase}' is a phase machine move.` };
  }
  return { ...base, allowed: false, reason: "not_in_phase_machine", message: `The phase machine has no move from '${fromPhase}' to '${toPhase}'. Phases allowed next from '${fromPhase}': ${nextText}.` };
}

// PLANNABLE_PHASES preserved as a derived backward-compat alias.
// plan-ready.mjs (and any other consumer) continues to import this name and
// receive today's 4-phase set: ["ready", "arch-approved", "planned", "executed"].
// Future Story 2/3 may migrate consumers to read OPERATION_TRANSITIONS.plan.from
// directly and drop this alias.
export const PLANNABLE_PHASES = OPERATION_TRANSITIONS.plan.from;

// Phases the exec-start re-plan reset rewrites to arch-approved before advancing
// (the declared reset_to_arch_approved recovery edge's `from`).
export const EXEC_START_RESET_PHASES = PHASE_MACHINE.recoveryEdges
  .find((e) => e.name === "reset_to_arch_approved").from;

// Phases rks_phase_repair may advance to integrated on trailer evidence alone (the declared
// shipped_story_repair recovery edge's `from`). backlog.fix.phase-repair-archives-shipped-story-reset-to-ready.
export const SHIPPED_REPAIR_FROM_PHASES = PHASE_MACHINE.recoveryEdges
  .find((e) => e.name === "shipped_story_repair").from;

// Post-integration phases exec_start must refuse to rewrite.
export const IMMUTABLE_PHASES = PHASE_MACHINE.immutable;

// Phase required for guardrails-off authorization (unchanged)
export const PHASE_GATE_GUARDRAIL = "arch-approved";

// Phase required for rks_exec to run. R1.3e v2: the plan writer now advances a
// successful plan arch-approved→executing (exec_start), so rks_exec gates on
// "executing" — not the v1 "planned". See backlog.fix.exec-gate-phase-mismatch-v2.
export const PHASE_GATE_EXEC = "executing";

/**
 * backlog.feat.wire-classify-chain-refusal
 *
 * Does the story's current PHASE permit this tool?
 *
 * This is the probe `classifyChainRefusal` needs. Without it that classifier is inert by
 * construction: its `phaseKnown` guard requires both a probe and a string phase, and with no
 * probe `phaseBlocks` is always false — so `blockedBy` can only ever report `'state'` and the
 * `'both'` / `wedged` case, which is the whole reason the classifier exists, is unreachable.
 *
 * Derived from OPERATION_TRANSITIONS rather than a hand-written map, so it cannot drift from
 * the phase machine the rest of the system obeys. Only tools that are genuinely phase-gated
 * are consulted; every other tool is phase-agnostic and must return true, or a chain refusal
 * would be blamed on the phase when the phase had nothing to do with it.
 *
 * @param {string} phase - the story's current frontmatter phase
 * @param {string} toolName
 * @returns {boolean} true when the phase permits the tool (or the tool is not phase-gated)
 */
export function phaseAllows(phase, toolName) {
  if (typeof phase !== "string" || phase === "") return true;

  const op = TOOL_PHASE_OPERATIONS[toolName];
  if (!op) return true; // not phase-gated

  const from = OPERATION_TRANSITIONS[op]?.from;
  if (!Array.isArray(from)) return true; // unknown operation — do not invent a refusal
  return from.includes(phase);
}

/**
 * Tools whose legality depends on the story phase, mapped to the phase-machine operation that
 * governs them. Deliberately small: a tool listed here that is NOT actually phase-gated would
 * produce false `phase`-blamed refusals, which is worse than reporting `state` alone.
 */
export const TOOL_PHASE_OPERATIONS = {
  rks_plan: "plan",
  // exec.mjs gates rks_exec on exactly PHASE_GATE_EXEC; exec_end is the row whose `from`
  // is exactly that phase (asserted below).
  rks_exec: "exec_end",
};

// PHASE_GATE_EXEC stays a literal (pinned as source text); fail at load if it drifts from
// the machine it is meant to agree with.
if (OPERATION_TRANSITIONS.exec_start.to !== PHASE_GATE_EXEC) {
  throw new Error(`PHASE_GATE_EXEC "${PHASE_GATE_EXEC}" != exec_start.to "${OPERATION_TRANSITIONS.exec_start.to}"`);
}
{
  const execFrom = OPERATION_TRANSITIONS[TOOL_PHASE_OPERATIONS.rks_exec]?.from;
  if (!Array.isArray(execFrom) || execFrom.length !== 1 || execFrom[0] !== PHASE_GATE_EXEC) {
    throw new Error(`TOOL_PHASE_OPERATIONS.rks_exec must map to an operation whose from is ["${PHASE_GATE_EXEC}"]`);
  }
}
