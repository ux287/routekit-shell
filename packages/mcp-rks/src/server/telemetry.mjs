import path from "path";
import fs from "fs";
import { ensureDir } from "./project.mjs";
import { recordExecOwnWrite } from "../exec/backup.mjs";

/** The project root of a <projectRoot>/.rks/telemetry/<file> path. */
function projectRootOfTelemetryFile(filePath) {
  return path.dirname(path.dirname(path.dirname(path.resolve(filePath))));
}

export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

export function appendCsvRow(filePath, headers, values) {
  ensureDir(path.dirname(filePath));
  const headerLine = `${headers.join(",")}`;
  const bodyLine = values
    .map((value) => {
      if (value === null || value === undefined) return "";
      const str = String(value).replace(/"/g, '""');
      return str.includes(",") ? `"${str}"` : str;
    })
    .join(",");
  // backlog.feat.guard-change-refused-before-build (AC52(c)): the header write and the row append are
  // recorded into the open run ledger from the bytes written (a no-op with no rks_exec run open).
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `${headerLine}\n`);
    recordExecOwnWrite(projectRootOfTelemetryFile(filePath), "appendCsvRow", filePath, `${headerLine}\n`, { append: true });
  }
  fs.appendFileSync(filePath, `${bodyLine}\n`);
  recordExecOwnWrite(projectRootOfTelemetryFile(filePath), "appendCsvRow", filePath, `${bodyLine}\n`, { append: true });
}

export function buildTelemetryMetrics(plan, appliedFileCount) {
  const summary = plan?.ragContextSummary || {};
  return {
    ragNotes: summary.notesHitCount ?? null,
    ragCode: summary.codeHitCount ?? null,
    ragKg: summary.kgHitCount ?? null,
    appliedFiles: appliedFileCount,
  };
}

// Onboarder telemetry payload shapes (metrics field contents):
//   onboarder.session.started:   { projectId, version, source }
//   onboarder.stage.started:     { stage }
//   onboarder.stage.completed:   { stage, durationSeconds, [storyId], [rawCost], [efficientCost], [wasteRatio], [prUrl], [prState] }
//   onboarder.stage.skipped:     { stage, reason }
//   onboarder.stage.failed:      { stage, failureReason, governorError }
//   onboarder.completed:         { totalDurationSeconds, totalTokens, storiesShipped, stagesSkipped }
//   onboarder.abandoned:         { stuckAt, lastTouchedAt }
export function recordTelemetry(projectRoot, payload) {
  // Use imported fs (ESM) instead of require. Be defensive about missing fields.
  const telemetryDir = path.join(projectRoot, ".rks", "telemetry");
  ensureDir(telemetryDir);
  const timestamp = payload && payload.timestamp ? String(payload.timestamp) : new Date().toISOString();
  const safeStamp = timestamp.replace(/[:.]/g, "-");
  const fileName = `${safeStamp}_${payload?.slug || payload?.runId || "run"}.json`;
  const filePath = path.join(telemetryDir, fileName);
  // Write full payload JSON
  const payloadBytes = JSON.stringify(payload, null, 2);
  fs.writeFileSync(filePath, payloadBytes);
  // backlog.feat.guard-change-refused-before-build (AC52(c)): the one per-run JSON this call computed,
  // recorded into the open run ledger from the bytes written (a no-op with no rks_exec run open).
  recordExecOwnWrite(projectRoot, "recordTelemetry", filePath, payloadBytes);

  // Append a summary CSV row (keep original schema). Be defensive if metrics missing.
  const summaryPath = path.join(telemetryDir, "summary.csv");
  const metrics = payload?.metrics || {};
  appendCsvRow(
    summaryPath,
    [
      "timestamp",
      "runId",
      "slug",
      "ragNotes",
      "ragCode",
      "ragKg",
      "appliedFiles",
      "guardrailScenario",
      "guardrailStatus",
    ],
    [
      timestamp,
      payload?.runId || "",
      payload?.slug || "",
      metrics.ragNotes ?? "",
      metrics.ragCode ?? "",
      metrics.ragKg ?? "",
      metrics.appliedFiles ?? "",
      payload?.guardrail?.scenario || "",
      payload?.guardrail?.status || "",
    ]
  );
}
