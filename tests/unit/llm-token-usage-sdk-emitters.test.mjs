/**
 * Witness for backlog.fix.llm-token-usage-complete-coverage: the two one-shot Anthropic SDK
 * call sites (server/qa-agent.mjs, agents/visual.mjs) emit llm.token_usage per response.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
// A plain constructor, NOT vi.fn().mockImplementation(...): under vitest 2.1.9, vi.restoreAllMocks()
// in the afterEach below calls mockRestore on EVERY mock, which drops an implementation set with
// mockImplementation and would leave new Anthropic() without messages from the second test on.
vi.mock("@anthropic-ai/sdk", () => ({
  default: function Anthropic() {
    return { messages: { create: (...args) => createMock(...args) } };
  },
}));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(async () => Buffer.from("fake-png")) };
});

import { getTelemetryCollector, resetTelemetryCollector } from "@routekit/telemetry/collector";
import { runQaAgentReview } from "../../packages/mcp-rks/src/server/qa-agent.mjs";
import { assessScreenshot } from "../../packages/mcp-rks/src/agents/visual.mjs";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const USAGE = { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 };
const EXPECTED_TOKENS = { in: 900, out: 120, cacheRead: 50, cacheCreate: 25 };
const tokenEvents = (spy) => spy.mock.calls.filter((c) => c[0] === "llm.token_usage");
const QA_INPUT = { plan: { steps: [] }, tddApplicable: "none", testCode: "t", implementationCode: "i", projectId: "proj-qa" };
const CHECK = { url: "http://localhost:3000", criteria: "header is visible" };

let savedKey;
let emitSpy;
beforeEach(() => {
  savedKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
  createMock.mockReset();
  resetTelemetryCollector();
  emitSpy = vi.spyOn(getTelemetryCollector(), "emit");
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
  vi.restoreAllMocks();
  resetTelemetryCollector();
});

const UNREADABLE = "I could not decide about these tests.";
const NO_VERDICT = ['{"reasoning":"none"}', '{"verdict":"maybe"}', "null", '[{"verdict":"block"}]'];
const fenced = (reply) => "```json\n" + JSON.stringify(reply) + "\n```";
/** Reviews with the model answering `text`; returns the review and every qa_agent.* event it emitted. */
async function reviewReply(text) {
  emitSpy.mockClear();
  createMock.mockResolvedValue({ content: [{ type: "text", text }] });
  const review = await runQaAgentReview(QA_INPUT);
  const events = emitSpy.mock.calls.filter((c) => c[0].startsWith("qa_agent.")).map(([type, , payload]) => ({ type, payload }));
  return { review, events };
}

describe("runQaAgentReview", () => {
  it("emits exactly one llm.token_usage per response with model, caller, projectId and cache fields", async () => {
    createMock.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ verdict: "pass", exploitableGaps: [] }) }],
      usage: USAGE,
    });
    const res = await runQaAgentReview(QA_INPUT);
    expect(res.ok).toBe(true);
    const events = tokenEvents(emitSpy);
    expect(events).toHaveLength(1);
    const [, projectId, payload] = events[0];
    expect(projectId).toBe("proj-qa");
    expect(payload.clientName).toBe("anthropic-sdk");
    expect(payload.model).toBe("claude-sonnet-5-5");
    expect(payload.caller).toBe("qa-agent");
    expect(payload.tokens).toEqual(EXPECTED_TOKENS);
    expect(emitSpy.mock.calls.some((c) => c[0] === "qa_agent.review")).toBe(true);
  });

  it("a response without usage still succeeds and emits no llm.token_usage", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ verdict: "pass" }) }] });
    const res = await runQaAgentReview(QA_INPUT);
    expect(res.ok).toBe(true);
    expect(tokenEvents(emitSpy)).toHaveLength(0);
  });

  it("qa_agent.review records the classification the prompt carried", async () => {
    createMock.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ verdict: "pass", exploitableGaps: [] }) }],
    });
    for (const [supplied, expected] of [["strong", "strong"], ["poor", "poor"], [undefined, "unknown"]]) {
      createMock.mockClear();
      emitSpy.mockClear();
      await runQaAgentReview({ ...QA_INPUT, tddApplicable: supplied });
      const prompt = createMock.mock.calls[0][0].messages[0].content;
      expect(prompt).toContain(`STORY CLASSIFICATION: ${expected}`);
      const reviews = emitSpy.mock.calls.filter((c) => c[0] === "qa_agent.review");
      expect(reviews).toHaveLength(1);
      expect(reviews[0][2].tddApplicable).toBe(expected);
    }
  });

  // backlog.fix.qa-review-telemetry-tells-failed-from-warn: the event says whether a review happened.
  it("a reply with no readable JSON is recorded as not performed with reason unparseable_reply", async () => {
    const { events } = await reviewReply(UNREADABLE);
    expect(events[0].payload).toMatchObject({ performed: false, reason: "unparseable_reply", verdict: null });
  });

  it("an empty or whitespace-only reply is recorded as not performed with reason no_verdict", async () => {
    for (const text of ["", " \n\t "]) {
      const { events } = await reviewReply(text);
      expect(events[0].payload).toMatchObject({ performed: false, reason: "no_verdict", verdict: null });
    }
  });

  it("a reply without a recognised verdict is recorded as not performed and its value is not recorded", async () => {
    for (const text of NO_VERDICT) {
      const { events } = await reviewReply(text);
      expect(events[0].payload, text).toMatchObject({ performed: false, reason: "no_verdict", verdict: null });
      expect(JSON.stringify(events), text).not.toMatch(/maybe|block/);
    }
  });

  it("a pass, warn or block reply is recorded as performed with its verdict and gap count", async () => {
    const replies = [{ verdict: "pass" }, { verdict: "warn", exploitableGaps: ["a"] }, { verdict: "block", exploitableGaps: ["a", "b"] }];
    for (const reply of replies) {
      for (const text of [JSON.stringify(reply), fenced(reply)]) {
        const { payload } = (await reviewReply(text)).events[0];
        expect(payload, text).toMatchObject({ performed: true, verdict: reply.verdict, gapCount: reply.exploitableGaps?.length ?? 0 });
        expect(payload, text).not.toHaveProperty("reason");
      }
    }
  });

  it("performed and reason on the event are not taken from keys in the reply", async () => {
    const reply = { verdict: "pass", performed: false, reason: "no_verdict", notPerformedReason: "agent_error" };
    const { payload } = (await reviewReply(JSON.stringify(reply))).events[0];
    expect(payload).toMatchObject({ performed: true, verdict: "pass" });
    expect(payload).not.toHaveProperty("reason");
  });

  it("every reply gives exactly one qa_agent.review event with tddApplicable and durationMs", async () => {
    for (const text of [UNREADABLE, "", '{"verdict":"maybe"}', '{"verdict":"pass"}']) {
      const { events } = await reviewReply(text);
      expect(events.map((e) => e.type), text).toEqual(["qa_agent.review"]);
      expect(events[0].payload.tddApplicable).toBe("none");
      expect(events[0].payload.durationMs).toBeTypeOf("number");
      expect(events[0].payload.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("the returned review is unchanged by what the event records", async () => {
    const { review } = await reviewReply(UNREADABLE);
    expect(review).toEqual({
      ok: true, blocked: false, verdict: "warn", reasoning: UNREADABLE, exploitableGaps: [], notPerformedReason: "unparseable_reply",
    });
    for (const text of ["", '{"verdict":"maybe"}', '{"verdict":"pass"}', '{"verdict":"block"}']) {
      expect((await reviewReply(text)).review, text).not.toHaveProperty("performed");
    }
  });

  it("a throwing token emit does not turn a good review into ok false", async () => {
    emitSpy.mockImplementation((type) => {
      if (type === "llm.token_usage") throw new Error("collector down");
    });
    createMock.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ verdict: "pass", exploitableGaps: [] }) }],
      usage: USAGE,
    });
    const res = await runQaAgentReview(QA_INPUT);
    expect(res.ok).toBe(true);
  });
});

describe("assessScreenshot", () => {
  const VISION_REPLY = { content: [{ type: "text", text: JSON.stringify({ passed: true, observation: "header shown" }) }], usage: USAGE };

  it("emits exactly one llm.token_usage per response, attributed to the supplied projectId", async () => {
    createMock.mockResolvedValue(VISION_REPLY);
    const out = await assessScreenshot("/virtual/shot.png", CHECK, { projectId: "proj-vis" });
    expect(out.passed).toBe(true);
    const events = tokenEvents(emitSpy);
    expect(events).toHaveLength(1);
    const [, projectId, payload] = events[0];
    expect(projectId).toBe("proj-vis");
    expect(payload.clientName).toBe("anthropic-sdk");
    expect(payload.model).toBe("claude-sonnet-5-5");
    expect(payload.caller).toBe("visual");
    expect(payload.tokens).toEqual(EXPECTED_TOKENS);
  });

  it("emits with a null projectId when no context is supplied", async () => {
    createMock.mockResolvedValue(VISION_REPLY);
    await assessScreenshot("/virtual/shot.png", CHECK);
    const events = tokenEvents(emitSpy);
    expect(events).toHaveLength(1);
    expect(events[0][1]).toBeNull();
  });

  it("a throwing token emit still returns the parsed assessment", async () => {
    emitSpy.mockImplementation((type) => {
      if (type === "llm.token_usage") throw new Error("collector down");
    });
    createMock.mockResolvedValue(VISION_REPLY);
    const out = await assessScreenshot("/virtual/shot.png", CHECK, { projectId: "proj-vis" });
    expect(out.passed).toBe(true);
    expect(out.observation).not.toMatch(/Vision API assessment failed/);
  });
});

describe("runVisualAgent threads projectId into assessScreenshot", () => {
  // runVisualAgent needs a browser and a dev server, so its single assessScreenshot call
  // (visual.mjs:422) is asserted on the source. Without this, production visual events could
  // carry a null projectId while every behavioural test above passes.
  const SRC = fs.readFileSync(path.join(ROOT, "packages/mcp-rks/src/agents/visual.mjs"), "utf8");

  it("passes a context object carrying projectId as the third argument", () => {
    const calls = [...SRC.matchAll(/await assessScreenshot\(([^;]*)\);/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatch(/^captureResult\.screenshotPath,\s*checkPlanEntry,\s*\{[^}]*\bprojectId\b[^}]*\}$/);
  });

  it("imports getTelemetryCollector from @routekit/telemetry", () => {
    expect(SRC).toMatch(/^import \{ getTelemetryCollector \} from ['"]@routekit\/telemetry['"];$/m);
  });
});
