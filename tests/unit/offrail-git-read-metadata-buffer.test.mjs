/**
 * backlog.fix.offrail-git-read-metadata-buffer-too-large: the pure helpers of offrail-git-read.mjs
 * (gitFailureReason, MAX_BUFFER_ERROR_CODES, META_MAX_BUFFER). Unit tier: no filesystem, no spawn.
 */
import { describe, it, expect } from "vitest";
import * as ogr from "../../packages/mcp-rks/src/shared/offrail-git-read.mjs";

describe("offrail git read metadata buffer helpers", () => {
  it("gitFailureReason maps both maxBuffer overflow codes to too_large and anything else to git_failed", () => {
    const inputs = [{ code: "ENOBUFS" }, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, { code: "EPIPE" }, { code: "ETIMEDOUT" }, {}, null, undefined];
    expect(typeof ogr.gitFailureReason).toBe("function");
    expect(inputs.map((e) => ogr.gitFailureReason(e))).toEqual(["too_large", "too_large", "git_failed", "git_failed", "git_failed", "git_failed", "git_failed"]);
    expect([...ogr.MAX_BUFFER_ERROR_CODES]).toEqual(["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]);
  });

  it("META_MAX_BUFFER is exported, equals 16 MiB and is smaller than OUTPUT_CAP_BYTES", () => {
    expect(ogr.META_MAX_BUFFER).toBe(16 * 1024 * 1024);
    expect(ogr.META_MAX_BUFFER).toBeLessThan(ogr.OUTPUT_CAP_BYTES);
  });
});
