// Optional bridge from the rks ranking call sites to the @routekit/memory lifecycle core
// (backlog.feat.memory-codification-cycle). The core is loaded by RELATIVE FILE URL, never by a bare
// package specifier: packages/memory is not on the rks-public publish allowlist, so a declared
// dependency would send a mirror clone's npm install to the registry for it. When the core is absent
// (the mirror, an installed copy of @routekit/rag) or broken, every factor is exactly 1 and ranking is
// what it was before this story. Nothing here throws.
const MEMORY_CORE_URL = new URL("../../memory/src/index.mjs", import.meta.url);

export const NEUTRAL_RANK_MULTIPLIER = () => 1;

export async function loadRankMultiplier(url = MEMORY_CORE_URL) {
  try {
    const mod = await import(String(url));
    return typeof mod.rankMultiplier === "function" ? mod.rankMultiplier : NEUTRAL_RANK_MULTIPLIER;
  } catch {
    return NEUTRAL_RANK_MULTIPLIER;
  }
}

let activeRankMultiplier = NEUTRAL_RANK_MULTIPLIER;

// Resolved once per process; callers await it before scoring. It never rejects.
export const memoryRankReady = loadRankMultiplier().then((fn) => {
  activeRankMultiplier = fn;
  return fn;
});

// Callers must await memoryRankReady before scoring: until it resolves the factor is the neutral 1,
// so a closed memory scored earlier would not be demoted.
// The factor for one ranked row: the core's multiplier when it is a number in (0, 1], otherwise 1.
export function memoryRankFactor(row, rankMultiplier = activeRankMultiplier) {
  try {
    const m = rankMultiplier(row);
    return typeof m === "number" && Number.isFinite(m) && m > 0 && m <= 1 ? m : 1;
  } catch {
    return 1;
  }
}
