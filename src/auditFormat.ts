/**
 * Human-readable formatting for the three audit record types.
 *
 * Each exported `format*` function converts a typed audit record into a
 * multi-line text block that is appended to the human-readable sidecar .txt
 * file alongside the machine-readable JSONL file. The two representations
 * contain the same information; the .txt version is intended for manual review
 * in a text editor or terminal pager.
 *
 * The formatting is intentionally simple: fixed-width banners/dividers,
 * labeled sections, and greedy word-wrap. No ANSI color codes are used so the
 * output is safe to open in any editor.
 *
 * Consumers: auditWriter.ts passes these functions as the `format` argument to
 * createDualAuditWriter().
 */
import type { LlmAuditRecord, TavilyAuditRecord, ReputabilityAuditRecord } from "./types.js";

/** Visual separator line used as a section banner (63 "=" chars). */
const BANNER = "=".repeat(63);
/** Visual separator line used between the header and body (63 "-" chars). */
const DIVIDER = "-".repeat(63);

/**
 * Greedy word-wrap with a fixed two-space indent on every output line.
 *
 * Preserves embedded newlines — each pre-existing `\n` in the input starts a
 * new paragraph that is wrapped independently. Words longer than (width - 2)
 * are emitted on their own line without truncation.
 *
 * @param text  - The text to wrap.
 * @param width - Maximum line length including the two-space indent.
 * @returns Wrapped string; each line is prefixed with two spaces.
 */
export function wordWrap(text: string, width: number): string {
  const indent = "  ";
  const maxLineLen = width - indent.length;

  // Split on embedded newlines first, then wrap each paragraph separately.
  const paragraphs = text.split("\n");
  const wrappedParagraphs = paragraphs.map((paragraph) => {
    const words = paragraph.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      return indent;
    }

    const lines: string[] = [];
    let current = "";

    for (const word of words) {
      if (current.length === 0) {
        current = word;
      } else if (current.length + 1 + word.length <= maxLineLen) {
        current += " " + word;
      } else {
        lines.push(indent + current);
        current = word;
      }
    }
    if (current.length > 0) {
      lines.push(indent + current);
    }

    return lines.join("\n");
  });

  return wrappedParagraphs.join("\n");
}

/**
 * Build a labeled section block: a "LABEL:\n" header followed by word-wrapped body text.
 *
 * @param label - Section label shown before the colon.
 * @param body  - Body text to word-wrap.
 * @param width - Wrap width passed to wordWrap().
 * @returns Multi-line string ending with a newline.
 */
function section(label: string, body: string, width: number): string {
  return `${label}:\n${wordWrap(body, width)}\n`;
}

/**
 * Format an LlmAuditRecord as a human-readable text block.
 *
 * Output structure:
 *  - Banner line (===...)
 *  - Timestamp | function name | model ID
 *  - Duration and token counts
 *  - Divider (---...)
 *  - SYSTEM PROMPT section
 *  - USER PROMPT section
 *  - RESPONSE section (or ERROR section on failure)
 *  - Trailing blank line
 *
 * @param r     - The LLM audit record to format.
 * @param width - Column width for word-wrapping prompt/response text.
 * @returns Multi-line string ready to append to a .txt sidecar file.
 */
export function formatLlmRecord(r: LlmAuditRecord, width: number): string {
  const header = `${r.timestamp} | ${r.function} | ${r.model}`;
  const meta = `durationMs=${r.durationMs}  inputTokens=${r.inputTokens}  outputTokens=${r.outputTokens}`;

  const parts: string[] = [
    BANNER,
    header,
    meta,
    DIVIDER,
    section("SYSTEM PROMPT", r.systemPrompt, width),
    section("USER PROMPT", r.userPrompt, width),
  ];

  if (r.error !== undefined) {
    parts.push(section("ERROR", r.error, width));
  } else {
    parts.push(section("RESPONSE", r.response, width));
  }

  parts.push("");
  return parts.join("\n");
}

/**
 * Format a TavilyAuditRecord as a human-readable text block.
 *
 * Output varies by function type:
 *  - "search" records show QUERY, SEARCH DEPTH, MAX RESULTS, and RESULTS.
 *  - "extract" records show URLS REQUESTED, EXTRACTED OK, and EXTRACTED FAILED counts.
 *  - Both show an ERROR section instead of results when the call threw.
 *
 * @param r     - The Tavily audit record to format.
 * @param width - Column width for word-wrapping URL lists and other text.
 * @returns Multi-line string ready to append to a .txt sidecar file.
 */
export function formatTavilyRecord(r: TavilyAuditRecord, width: number): string {
  const header = `${r.timestamp} | ${r.function}`;
  const meta = `durationMs=${r.durationMs}`;

  const parts: string[] = [BANNER, header, meta, DIVIDER];

  if (r.function === "search") {
    if (r.query !== undefined) {
      parts.push(section("QUERY", r.query, width));
    }
    if (r.searchDepth !== undefined) {
      parts.push(section("SEARCH DEPTH", r.searchDepth, width));
    }
    if (r.maxResults !== undefined) {
      parts.push(section("MAX RESULTS", String(r.maxResults), width));
    }
  }

  if (r.function === "extract") {
    if (r.urlsRequested !== undefined && r.urlsRequested.length > 0) {
      parts.push(section("URLS REQUESTED", r.urlsRequested.join("\n"), width));
    }
    if (r.extractedOk !== undefined) {
      parts.push(section("EXTRACTED OK", String(r.extractedOk), width));
    }
    if (r.extractedFailed !== undefined) {
      parts.push(section("EXTRACTED FAILED", String(r.extractedFailed), width));
    }
  }

  if (r.error !== undefined) {
    parts.push(section("ERROR", r.error, width));
  } else if (r.results !== undefined && r.results.length > 0) {
    const resultLines = r.results
      .map((res) => `${res.url}${res.title !== undefined ? ` — ${res.title}` : ""}`)
      .join("\n");
    parts.push(section("RESULTS", resultLines, width));
  }

  parts.push("");
  return parts.join("\n");
}

/**
 * Format a ReputabilityAuditRecord as a human-readable text block.
 *
 * Output sections (each omitted when empty):
 *  - BLOCKLISTED — URLs dropped by the static domain blocklist.
 *  - CLASSIFIED  — LLM classifier verdicts in "[verdict] url — reason" format.
 *  - KEPT        — URLs that passed all filtering and were scored.
 *  - ERROR       — Classifier error, if present (CLASSIFIED will be absent).
 *
 * @param r     - The reputability audit record to format.
 * @param width - Column width for word-wrapping URL and reason text.
 * @returns Multi-line string ready to append to a .txt sidecar file.
 */
export function formatReputabilityRecord(r: ReputabilityAuditRecord, width: number): string {
  const header = `${r.timestamp} | ${r.function}`;
  const meta = `durationMs=${r.durationMs}  totalCandidates=${r.totalCandidates}  kept=${r.kept.length}`;

  const parts: string[] = [BANNER, header, meta, DIVIDER];

  if (r.blocklisted.length > 0) {
    parts.push(section("BLOCKLISTED", r.blocklisted.join("\n"), width));
  }

  if (r.classified.length > 0) {
    const classifiedLines = r.classified
      .map((c) => `[${c.verdict}] ${c.url} — ${c.reason}`)
      .join("\n");
    parts.push(section("CLASSIFIED", classifiedLines, width));
  }

  if (r.kept.length > 0) {
    parts.push(section("KEPT", r.kept.join("\n"), width));
  }

  if (r.error !== undefined) {
    parts.push(section("ERROR", r.error, width));
  }

  parts.push("");
  return parts.join("\n");
}
