/**
 * backlog.fix.run-write-ledger-keeps-hash-state-not-bytes
 *
 * The run write ledger keeps, per run-folder entry, a digest plus a copyable sha256 state instead of
 * a Buffer copy of the bytes written. Every digest and every exemption is unchanged.
 *
 * Real backup.mjs, real files under a temp dir (tests/helpers/tmp.mjs). No subprocess is spawned.
 * testRequirement -> test: each `it` title starts with the AC it covers.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { makeTempDir } from "../helpers/tmp.mjs";
import {
  LEDGER_ABSENT,
  openRunWriteLedger,
  closeRunWriteLedger,
  recordRunWrite,
  recordRunAppend,
  recordExecOwnWrite,
  captureLedgerAppendBaseline,
  ledgerExemptionFor,
  writePreservedUntracked,
} from "../../packages/mcp-rks/src/exec/backup.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const holdsBytes = (entry) => Object.values(entry).some((v) => v instanceof Uint8Array);
const opened = [];

function openFixture(prefix) {
  const root = makeTempDir(prefix);
  const runDir = path.join(root, ".rks", "runs", "r1");
  fs.mkdirSync(path.join(runDir, "apply"), { recursive: true });
  const ledger = openRunWriteLedger({ projectRoot: root, runDir, planArchiveRel: ".rks/plans/r1.json" });
  opened.push(runDir);
  const rel = (abs) => path.relative(root, abs).split(path.sep).join("/");
  return { root, runDir, ledger, rel };
}

afterEach(() => {
  while (opened.length) closeRunWriteLedger(opened.pop());
});

describe("run write ledger hash state", () => {
  it("AC1 recordRunWrite keeps no Buffer copy of the written bytes in the ledger entry", () => {
    const { runDir, ledger } = openFixture("ledger-hash-nobuf");
    const file = path.join(runDir, "exec-state.json");
    const A = Buffer.from('{"a":1}\n');
    fs.writeFileSync(file, A);
    expect(recordRunWrite(runDir, file, A)).toEqual({ recorded: true, reason: null });
    const entry = ledger.entries.get(path.resolve(file));
    expect(entry.digest).toBe(sha(A));
    expect(holdsBytes(entry)).toBe(false);
    expect(Object.keys(entry).sort()).toEqual(["digest", "hash"]);
    expect(typeof entry.hash.copy).toBe("function");
    expect(recordRunAppend(runDir, file, "more\n").recorded).toBe(true);
    expect(holdsBytes(ledger.entries.get(path.resolve(file)))).toBe(false);
    expect(Object.keys(ledger.entries.get(path.resolve(file))).sort()).toEqual(["digest", "hash"]);
  });

  it("AC2 an append after a write yields the sha256 of the concatenation and is exempt only for exactly those bytes", () => {
    const { runDir, ledger, rel } = openFixture("ledger-hash-append");
    const file = path.join(runDir, "apply", "apply.log");
    const A = Buffer.from("line one\n");
    const B = Buffer.from("rollback: ok\n");
    fs.writeFileSync(file, A);
    expect(recordRunWrite(runDir, file, A).recorded).toBe(true);
    expect(recordRunAppend(runDir, file, B)).toEqual({ recorded: true, reason: null });
    expect(ledger.entries.get(path.resolve(file)).digest).toBe(sha(Buffer.concat([A, B])));
    fs.writeFileSync(file, Buffer.concat([A, B]));
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(true);
    fs.writeFileSync(file, A);
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(false);
    fs.writeFileSync(file, Buffer.concat([A, B, Buffer.from("x")]));
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(false);
    fs.writeFileSync(file, Buffer.concat([B, A]));
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(false);
  });

  it("AC2 successive appends each extend the recorded digest without consuming the hash state", () => {
    const { runDir, ledger, rel } = openFixture("ledger-hash-twice");
    const file = path.join(runDir, "apply", "apply.log");
    const A = Buffer.from("first\n");
    const B = Buffer.from("second\n");
    const C = Buffer.from("third\n");
    recordRunWrite(runDir, file, A);
    expect(recordRunAppend(runDir, file, B)).toEqual({ recorded: true, reason: null });
    expect(ledger.entries.get(path.resolve(file)).digest).toBe(sha(Buffer.concat([A, B])));
    expect(recordRunAppend(runDir, file, C)).toEqual({ recorded: true, reason: null });
    expect(ledger.entries.get(path.resolve(file)).digest).toBe(sha(Buffer.concat([A, B, C])));
    fs.writeFileSync(file, Buffer.concat([A, B, C]));
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(true);
  });

  it("AC3 an append to a path with no prior entry returns no_earlier_bytes and leaves the path not exempt", () => {
    const { runDir, ledger, rel } = openFixture("ledger-hash-noprior");
    const file = path.join(runDir, "apply", "never-written.log");
    const B = Buffer.from("appended\n");
    fs.writeFileSync(file, B);
    expect(recordRunAppend(runDir, file, B)).toEqual({ recorded: false, reason: "no_earlier_bytes" });
    expect(ledger.entries.has(path.resolve(file))).toBe(false);
    expect(ledgerExemptionFor(runDir, rel(file))).toBe(false);
  });

  it("AC3 an append to an entry that was moved away returns no_earlier_bytes and leaves the path not exempt", () => {
    const { runDir, ledger, rel } = openFixture("ledger-hash-movedaway");
    const res = writePreservedUntracked(runDir, { paths: ["a.txt"], planTargets: [] });
    expect(res.ok).toBe(true);
    const tmp = `${res.path}.${process.pid}.tmp`;
    expect(ledger.entries.get(path.resolve(tmp)).digest).toBe(LEDGER_ABSENT);
    expect(recordRunAppend(runDir, tmp, "x\n")).toEqual({ recorded: false, reason: "no_earlier_bytes" });
    expect(ledger.entries.has(path.resolve(tmp))).toBe(false);
    expect(ledgerExemptionFor(runDir, rel(tmp))).toBe(false);
    fs.writeFileSync(tmp, "x\n");
    expect(ledgerExemptionFor(runDir, rel(tmp))).toBe(false);
  });

  it("AC4 a moved entry carries its hash state so an append after the move is recorded with the correct digest", () => {
    const { runDir, ledger, rel } = openFixture("ledger-hash-move");
    const res = writePreservedUntracked(runDir, { paths: ["a.txt"], planTargets: [] });
    expect(res.ok).toBe(true);
    const P = fs.readFileSync(res.path);
    const B = Buffer.from("\n");
    expect(ledger.entries.get(path.resolve(res.path)).digest).toBe(sha(P));
    expect(recordRunAppend(runDir, res.path, B)).toEqual({ recorded: true, reason: null });
    const entry = ledger.entries.get(path.resolve(res.path));
    expect(entry.digest).toBe(sha(Buffer.concat([P, B])));
    expect(holdsBytes(entry)).toBe(false);
    expect(Object.keys(entry).sort()).toEqual(["digest", "hash"]);
    expect(typeof entry.hash.copy).toBe("function");
    fs.appendFileSync(res.path, B);
    expect(ledgerExemptionFor(runDir, rel(res.path))).toBe(true);
    fs.writeFileSync(res.path, P);
    expect(ledgerExemptionFor(runDir, rel(res.path))).toBe(false);
  });

  it("AC5 the AC52(c) append path stays compared byte-for-byte against the baseline plus exec's appends", () => {
    const { root, runDir } = openFixture("ledger-hash-c");
    const CSV_REL = ".rks/telemetry/summary.csv";
    const csv = path.join(root, CSV_REL);
    fs.mkdirSync(path.dirname(csv), { recursive: true });
    const HEADER = "timestamp,runId\n";
    const ROW = "late,1\n";
    fs.writeFileSync(csv, HEADER);
    expect(captureLedgerAppendBaseline(runDir).captured).toBe(true);
    expect(recordExecOwnWrite(root, "appendCsvRow", csv, Buffer.from(ROW), { append: true }).recorded).toBe(true);
    fs.writeFileSync(csv, HEADER + ROW);
    expect(ledgerExemptionFor(runDir, CSV_REL)).toBe(true);
    fs.writeFileSync(csv, HEADER + "LATE,1\n");
    expect(ledgerExemptionFor(runDir, CSV_REL)).toBe(false);
    fs.writeFileSync(csv, HEADER);
    expect(ledgerExemptionFor(runDir, CSV_REL)).toBe(false);
  });
});
