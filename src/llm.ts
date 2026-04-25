/**
 * Anthropic LLM client factory.
 *
 * Wraps the Anthropic SDK to implement the LlmClient interface. Every API call
 * is wrapped by the internal `audited()` helper, which records timing, prompts,
 * response text, and token usage (or the error message) to a dual-format audit
 * log (JSONL + human-readable .txt sidecar) before returning.
 *
 * Side effects:
 *  - Network: one HTTPS call to api.anthropic.com per LlmClient method.
 *  - File I/O: two appends per call (audit JSONL + audit .txt). Append errors
 *    are swallowed with a stderr warning and do not propagate.
 *
 * The sidecar .txt path is derived from the .jsonl path by replacing the
 * filename; callers only need to supply the .jsonl path.
 */
import Anthropic from "@anthropic-ai/sdk";
import * as path from "node:path";
import type {
  LlmClient,
  LlmAuditRecord,
  RefineInput,
  ArticleInput,
  ClassifyInput,
  ClassifyResult,
  SourceVerdict,
} from "./types.js";
import { LLM_AUDIT_TEXT_FILENAME, AUDIT_WRAP_WIDTH } from "./config.js";
import { formatLlmRecord } from "./auditFormat.js";
import { createDualAuditWriter } from "./auditWriter.js";
import {
  craftInitialQueryPrompt,
  refineQueryPrompt,
  writeArticlePrompt,
  classifySourcesPrompt,
} from "./llmPrompts.js";

/**
 * Construct an LlmClient backed by the Anthropic messages API.
 *
 * @param apiKey       - Anthropic API key (from ANTHROPIC_API_KEY env var).
 * @param model        - Anthropic model ID to use for all calls (e.g. "claude-sonnet-4-6").
 * @param auditLogPath - Absolute path to the per-topic LLM audit .jsonl file.
 *   The human-readable sidecar is placed in the same directory with the name
 *   defined by LLM_AUDIT_TEXT_FILENAME.
 * @param fetchImpl    - Optional fetch implementation injected for testing;
 *   omit in production (globalThis.fetch is used by default via the SDK).
 * @returns An LlmClient whose methods correspond to the four LLM operations.
 */
export function createLlmClient(
  apiKey: string,
  model: string,
  auditLogPath: string,
  fetchImpl?: typeof fetch
): LlmClient {
  const clientOptions: ConstructorParameters<typeof Anthropic>[0] = { apiKey };
  // The Anthropic SDK accepts a custom fetch via the options object, but the
  // type definitions don't expose it — cast to bypass the type check.
  if (fetchImpl !== undefined) {
    (clientOptions as Record<string, unknown>)["fetch"] = fetchImpl;
  }
  const anthropic = new Anthropic(clientOptions);

  // Derive the sidecar .txt path from the .jsonl path by replacing the filename.
  const auditTextPath = path.join(path.dirname(auditLogPath), LLM_AUDIT_TEXT_FILENAME);

  const appendAuditRecord = createDualAuditWriter<LlmAuditRecord>(
    auditLogPath,
    auditTextPath,
    formatLlmRecord,
    AUDIT_WRAP_WIDTH
  );

  /**
   * Extract text content and token counts from an Anthropic SDK response.
   * Returns empty text and zero counts when the first content block is absent
   * or not a text block.
   */
  function parseAnthropicResponse(
    resp: Anthropic.Message
  ): { text: string; inputTokens: number; outputTokens: number } {
    const content = resp.content[0];
    const text = content?.type === "text" ? content.text : "";
    const inputTokens = resp.usage?.input_tokens ?? 0;
    const outputTokens = resp.usage?.output_tokens ?? 0;
    return { text, inputTokens, outputTokens };
  }

  /**
   * Wrap an Anthropic API call with audit logging.
   *
   * Executes `call()`, records the result (or error) to the audit log, then
   * either returns the response text or rethrows the original error. The audit
   * record is always written, even on failure, so every call is traceable.
   *
   * @param fnName      - The LlmAuditRecord function discriminator.
   * @param systemPrompt - System prompt sent to the model (for the audit log).
   * @param userPrompt   - User prompt sent to the model (for the audit log).
   * @param call         - Thunk that performs the actual Anthropic SDK call.
   * @returns The response text on success; rethrows on failure.
   */
  async function audited(
    fnName: LlmAuditRecord["function"],
    systemPrompt: string,
    userPrompt: string,
    call: () => Promise<{ text: string; inputTokens: number; outputTokens: number }>
  ): Promise<string> {
    const start = Date.now();
    const timestamp = new Date().toISOString();

    try {
      const result = await call();
      const record: LlmAuditRecord = {
        timestamp,
        function: fnName,
        model,
        systemPrompt,
        userPrompt,
        response: result.text,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: Date.now() - start,
      };
      await appendAuditRecord(record);
      return result.text;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const record: LlmAuditRecord = {
        timestamp,
        function: fnName,
        model,
        systemPrompt,
        userPrompt,
        response: "",
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Date.now() - start,
        error: errorMsg,
      };
      await appendAuditRecord(record);
      throw err;
    }
  }

  /**
   * Craft an optimal Tavily search query for the given research topic.
   *
   * On API failure, logs a warning to stderr and falls back to the raw topic
   * string so the pipeline can always proceed to the search step.
   *
   * @param topic - User-supplied free-text research topic.
   * @returns A concise search query string (≤~15 words).
   */
  async function craftInitialQuery(topic: string): Promise<string> {
    const { system: systemPrompt, user: userPrompt } = craftInitialQueryPrompt(topic);

    try {
      const text = await audited("craftInitialQuery", systemPrompt, userPrompt, async () => {
        const response = await anthropic.messages.create({
          model,
          max_tokens: 100,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        });
        return parseAnthropicResponse(response);
      });
      return text.trim();
    } catch {
      process.stderr.write(
        "Warning: query-crafting LLM call failed; using raw topic as query.\n"
      );
      return topic;
    }
  }

  /**
   * Produce a refined query given context about why earlier queries fell short.
   *
   * Unlike craftInitialQuery, this call is NOT wrapped in a try/catch — a
   * failure here propagates to the caller (pipeline.ts), which will surface
   * it as a run error. The initial query fallback is sufficient safety for the
   * common case; refinement failures are rare and worth surfacing.
   *
   * @param input - Prior queries, last diversity score, and per-site hits.
   * @returns A new search query string.
   */
  async function refineQuery(input: RefineInput): Promise<string> {
    const { system: systemPrompt, user: userPrompt } = refineQueryPrompt(input);

    const text = await audited("refineQuery", systemPrompt, userPrompt, async () => {
      const response = await anthropic.messages.create({
        model,
        max_tokens: 100,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      });
      return parseAnthropicResponse(response);
    });

    return text.trim();
  }

  /**
   * Write a source-grounded research article in GitHub-flavored Markdown.
   *
   * Uses a higher max_tokens budget (2048) than query calls because article
   * output is substantially longer.
   *
   * @param input - Topic, target word count, and successfully extracted docs.
   * @returns Trimmed Markdown string including title, body, and ## Sources section.
   */
  async function writeArticle(input: ArticleInput): Promise<string> {
    const { system: systemPrompt, user: userPrompt } = writeArticlePrompt(input);

    const text = await audited("writeArticle", systemPrompt, userPrompt, async () => {
      const response = await anthropic.messages.create({
        model,
        max_tokens: 2048,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      });
      const parsed = parseAnthropicResponse(response);
      return { ...parsed, text: parsed.text.trim() };
    });

    return text;
  }

  /**
   * Classify candidate URLs by source reputability using the LLM.
   *
   * The model is instructed to return JSON. Because LLMs occasionally wrap JSON
   * in markdown code fences or produce unexpected shapes, this function strips
   * fences and validates the response structure before returning. On any parse
   * or shape failure, it falls back to marking all candidates as "other" and
   * logs a warning — the pipeline continues rather than crashing.
   *
   * @param input - Topic and URL/title/snippet triples for all non-blocklisted results.
   * @returns Typed ClassifyResult; verdict defaults to "other" on parse failure.
   */
  async function classifySources(input: ClassifyInput): Promise<ClassifyResult> {
    const { system: systemPrompt, user: userPrompt } = classifySourcesPrompt(input);

    const rawText = await audited("classifySources", systemPrompt, userPrompt, async () => {
      const response = await anthropic.messages.create({
        model,
        max_tokens: 1024,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      });
      return parseAnthropicResponse(response);
    });

    // Parse the JSON response; fall back gracefully on any parse or shape failure.
    try {
      // Strip markdown code fences if the model wraps the JSON in them.
      const stripped = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
      const parsed = JSON.parse(stripped) as unknown;

      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !Array.isArray((parsed as Record<string, unknown>)["verdicts"])
      ) {
        throw new Error("unexpected shape");
      }

      const rawVerdicts = (parsed as { verdicts: unknown[] }).verdicts;
      const verdicts: SourceVerdict[] = rawVerdicts.map((v) => {
        const item = v as Record<string, unknown>;
        const verdict = item["verdict"];
        // Coerce any unrecognized verdict value to "other" rather than failing.
        if (
          verdict !== "reputable" &&
          verdict !== "blog" &&
          verdict !== "news" &&
          verdict !== "other"
        ) {
          return {
            url: String(item["url"] ?? ""),
            verdict: "other" as const,
            reason: String(item["reason"] ?? "unknown verdict value"),
          };
        }
        return {
          url: String(item["url"] ?? ""),
          verdict,
          reason: String(item["reason"] ?? ""),
        };
      });

      return { verdicts };
    } catch {
      process.stderr.write(
        "Warning: classifySources output unparseable; treating all candidates as 'other'.\n"
      );
      const fallbackVerdicts: SourceVerdict[] = input.candidates.map((c) => ({
        url: c.url,
        verdict: "other" as const,
        reason: "classifier output unparseable",
      }));
      return { verdicts: fallbackVerdicts };
    }
  }

  return { craftInitialQuery, refineQuery, writeArticle, classifySources };
}
