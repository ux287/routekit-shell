import { resolveBackend } from "../llm/backend.mjs";
import { getTelemetryCollector } from "@routekit/telemetry";
import { assertAnthropicCredential } from "../llm/credential-preflight.mjs";
import { DEFAULT_SONNET_MODEL } from "../shared/default-models.mjs";
import { SUBSCRIPTION_REFUSAL_REASON } from "../llm/claude-cli/subscription-status.mjs";
import { extractJsonFromText } from "../agents/runner.mjs";

const VERDICTS = new Set(["block", "warn", "pass"]);

const TDD_GUIDANCE = `TDD-APPLICABLE STORY - Additional checks:
- Does the failing test actually reproduce the bug, or just a symptom?
- What related bug could exist that this test wouldn't catch?
- Is there a way to pass this test while still being broken?`;

const NON_TDD_GUIDANCE = `NON-TDD STORY - Focus on:
- What failure mode is completely unhandled?
- Where is the riskiest code path?
- What would a malicious user try?`;

const QA_AGENT_PROMPT = `You are a QA Agent with a FALSIFICATION mindset. Your job is to FIND BUGS that tests would miss.

PHILOSOPHY:
- Assume all software has bugs
- Your job is NOT to validate tests look good
- Your job IS to find the exploitable gap
- Success = "I tried hard but couldn't break it" (disappointed, not satisfied)

STORY CLASSIFICATION: {{tddApplicable}}

{{classificationGuidance}}

ADVERSARIAL QUESTIONS TO ASK:
- What happens if I pass null here?
- What if the network fails mid-operation?
- What if two requests arrive simultaneously?
- What if the input is empty? Huge? Contains special characters?

PLANNED TESTS:
{{testCode}}

IMPLEMENTATION BEING TESTED:
{{implementationCode}}

RESPOND WITH JSON:
{
  "verdict": "block" | "warn" | "pass",
  "exploitableGaps": ["gap1", "gap2"],
  "missingTestCases": ["case1", "case2"],
  "reasoning": "Why I believe these gaps exist",
  "disappointment": "What I tried but couldn't break" // Only if verdict is pass
}`;

/**
 * Fill the prompt template (backlog.fix.exec-qa-agent-unrendered-prompt-empty-artifacts). One pass
 * with a function replacer: the planned code is inserted as it is, so `$&`-style sequences are not
 * expanded and a placeholder quoted inside that code is not filled in. `implementationNote` says why
 * there is no implementation text when none was planned.
 */
function renderQaPrompt({ classification, testCode, implementationCode, implementationNote }) {
  const values = {
    tddApplicable: classification,
    classificationGuidance: classification === 'strong' ? TDD_GUIDANCE : NON_TDD_GUIDANCE,
    testCode: testCode || 'No test code provided',
    implementationCode: implementationCode || implementationNote || 'No implementation code provided',
  };
  return QA_AGENT_PROMPT.replace(/\{\{(\w+)\}\}/g, (_marker, name) => values[name]);
}

/**
 * Read the model's reply (backlog.fix.exec-qa-agent-empty-inputs). `notPerformedReason` is null only
 * when the reply holds a recognised verdict; otherwise nobody reviewed the plan and it says why.
 */
function readReply(replyText) {
  const text = typeof replyText === "string" ? replyText : "";
  if (!text.trim()) return { reply: { reasoning: "(empty reply)" }, notPerformedReason: "no_verdict" };
  const parsed = extractJsonFromText(text);
  if (parsed === undefined) {
    return { reply: { verdict: "warn", reasoning: text, exploitableGaps: [] }, notPerformedReason: "unparseable_reply" };
  }
  if (!VERDICTS.has(parsed?.verdict)) return { reply: { reasoning: text }, notPerformedReason: "no_verdict" };
  return { reply: parsed, notPerformedReason: null };
}

/**
 * Ask the QA agent to review the planned tests. Every result carries `notPerformedReason`: null for a
 * real verdict, else agent_error, subscription_unavailable, no_verdict or unparseable_reply. `blocked`
 * is true only for a block verdict, so a caller must also check notPerformedReason: rks_exec stops on both.
 */
export async function runQaAgentReview({ plan, tddApplicable, testCode, implementationCode, implementationNote, projectId }) {
  const collector = getTelemetryCollector();
  const startTime = Date.now();
  // Resolved once, so the prompt and the qa_agent.review event always name the same value.
  const classification = tddApplicable || 'unknown';

  try {
    // Invoke-time credential gate (shared guard) — clear, value-free error before the SDK is
    // constructed on a keyless boot; surfaced by the enclosing catch as a graceful { ok:false }.
    // backlog.feat.oneshot-callers-keyless-reachable (AC1, AC2): with no key the backend is
    // resolved, and the guard's error stands unless that backend is the claude-cli one-shot. A
    // throw from resolution counts as "not claude-cli". The keyed path is unchanged.
    let noKeyBackend = null;
    try {
      assertAnthropicCredential();
    } catch (credentialError) {
      try {
        noKeyBackend = resolveBackend({ caller: "qa-agent", pinProvider: "anthropic" });
      } catch {
        noKeyBackend = null;
      }
      if (noKeyBackend?.id !== "claude-cli") throw credentialError;
    }
    const backend = noKeyBackend || resolveBackend({ caller: "qa-agent", pinProvider: "anthropic" });
    const prompt = renderQaPrompt({ classification, testCode, implementationCode, implementationNote });

    const model = DEFAULT_SONNET_MODEL;
    const completion = await backend.complete({
      transport: "sdk",
      model,
      prompt,
      maxTokens: 4096,
      context: { projectId: projectId || null, caller: "qa-agent" },
    });
    // AC4: a one-shot refusal is detected from its reason field (never its error text). No retry,
    // and never ok:true without a verdict.
    if (completion?.reason === SUBSCRIPTION_REFUSAL_REASON) {
      const error = completion.message || completion.error || SUBSCRIPTION_REFUSAL_REASON;
      collector.emit("qa_agent.error", projectId, { error, reason: SUBSCRIPTION_REFUSAL_REASON });
      return {
        ok: false,
        blocked: false, // no block verdict was given; exec stops on notPerformedReason
        error,
        reason: SUBSCRIPTION_REFUSAL_REASON,
        notPerformedReason: SUBSCRIPTION_REFUSAL_REASON,
        fallback: "none",
        ...(completion.probeReason ? { probeReason: completion.probeReason } : {}),
      };
    }
    const { content: replyText, usage, usageEmitted } = completion;

    // One llm.token_usage per billed response (backlog.fix.llm-token-usage-complete-coverage).
    // Best-effort: a throwing collector never turns a good review into ok:false.
    if (!usageEmitted && usage) {
      try {
        collector.emit("llm.token_usage", projectId || null, {
          clientName: "anthropic-sdk",
          model,
          caller: "qa-agent",
          tokens: {
            in: usage.input_tokens ?? 0,
            out: usage.output_tokens ?? 0,
            cacheRead: usage.cache_read_input_tokens ?? 0,
            cacheCreate: usage.cache_creation_input_tokens ?? 0,
          },
        });
      } catch { /* telemetry is best-effort */ }
    }

    const { reply: result, notPerformedReason } = readReply(replyText);

    // From notPerformedReason, like exec's qaReview, so an unreadable reply is not counted as a warn.
    collector.emit("qa_agent.review", projectId, {
      performed: !notPerformedReason,
      ...(notPerformedReason ? { reason: notPerformedReason } : {}),
      verdict: notPerformedReason ? null : result.verdict,
      gapCount: result.exploitableGaps?.length || 0,
      tddApplicable: classification,
      durationMs: Date.now() - startTime,
    });

    // This module's own fields come last, so a reply that happens to use the same keys cannot replace them.
    return {
      ...result,
      ok: true,
      blocked: result.verdict === 'block',
      notPerformedReason,
    };
  } catch (error) {
    collector.emit("qa_agent.error", projectId, { error: error.message });
    return {
      ok: false,
      error: error.message,
      notPerformedReason: "agent_error",
      blocked: false, // no block verdict was given; exec stops on notPerformedReason
    };
  }
}
