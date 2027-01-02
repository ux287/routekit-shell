/**
 * Prefix every console.error / console.warn line with an ISO-8601 timestamp. Dependency-free on
 * purpose: bin/plan-worker.mjs imports it first and installs it before any other statement, so
 * every worker-log line is stamped
 * (backlog.fix.plan-worker-timestamps-before-first-log; moved from server/planner-llm.mjs).
 * A string first argument gets the timestamp and one space prepended; any other first argument
 * gets the timestamp inserted before it. Later arguments pass through unchanged.
 */
export function installIsoTimestamps(target, now = Date.now) {
  for (const method of ["error", "warn"]) {
    const original = target?.[method];
    if (typeof original !== "function") continue;
    target[method] = (...args) => {
      const stamp = new Date(now()).toISOString();
      if (typeof args[0] === "string") return original.call(target, `${stamp} ${args[0]}`, ...args.slice(1));
      return original.call(target, stamp, ...args);
    };
  }
  return target;
}
