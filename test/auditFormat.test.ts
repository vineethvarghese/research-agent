/**
 * Tests for src/auditFormat.ts — wordWrap, formatLlmRecord,
 * formatTavilyRecord, formatReputabilityRecord.
 *
 * Assertions use toContain for key markers to avoid brittle whitespace coupling.
 */

import { describe, it, expect } from "vitest";
import {
  wordWrap,
  formatLlmRecord,
  formatTavilyRecord,
  formatReputabilityRecord,
} from "../src/auditFormat.js";
import type {
  LlmAuditRecord,
  TavilyAuditRecord,
  ReputabilityAuditRecord,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLlmRecord(overrides: Partial<LlmAuditRecord> = {}): LlmAuditRecord {
  return {
    timestamp: "2024-01-15T12:00:00.000Z",
    function: "craftInitialQuery",
    model: "claude-sonnet-4-6",
    systemPrompt: "You are a helpful assistant.",
    userPrompt: "Research topic: RAG evaluation",
    response: "retrieval augmented generation benchmarks",
    inputTokens: 42,
    outputTokens: 88,
    durationMs: 1234,
    ...overrides,
  };
}

function makeSearchRecord(overrides: Partial<TavilyAuditRecord> = {}): TavilyAuditRecord {
  return {
    timestamp: "2024-01-15T12:00:00.000Z",
    function: "search",
    durationMs: 500,
    query: "RAG evaluation benchmarks",
    resultCount: 3,
    results: [
      { url: "https://arxiv.org/abs/1", title: "Paper One" },
      { url: "https://nature.com/article", title: "Nature Article" },
    ],
    ...overrides,
  };
}

function makeExtractRecord(overrides: Partial<TavilyAuditRecord> = {}): TavilyAuditRecord {
  return {
    timestamp: "2024-01-15T12:00:00.000Z",
    function: "extract",
    durationMs: 750,
    urlsRequested: ["https://arxiv.org/abs/1", "https://nature.com/article"],
    extractedOk: 1,
    extractedFailed: 1,
    ...overrides,
  };
}

function makeReputabilityRecord(
  overrides: Partial<ReputabilityAuditRecord> = {}
): ReputabilityAuditRecord {
  return {
    timestamp: "2024-01-15T12:00:00.000Z",
    function: "reputabilityFilter",
    durationMs: 120,
    totalCandidates: 3,
    blocklisted: ["https://medium.com/@user/post"],
    classified: [
      { url: "https://arxiv.org/abs/1", verdict: "reputable", reason: "peer-reviewed" },
      { url: "https://nature.com/article", verdict: "reputable", reason: "established publisher" },
    ],
    kept: ["https://arxiv.org/abs/1", "https://nature.com/article"],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// wordWrap()
// ---------------------------------------------------------------------------

describe("wordWrap(text, width)", () => {
  it("greedy packing wraps long text across multiple lines with two-space indent", () => {
    const result = wordWrap("one two three four five", 12);
    const lines = result.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(result).toContain("one");
    expect(result).toContain("five");
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    for (const line of nonEmpty) {
      expect(line.startsWith("  ")).toBe(true);
    }
  });

  it("words longer than the effective width are placed on their own line and not broken", () => {
    const longWord = "superlongwordthatexceedswidth";
    const result = wordWrap(`short ${longWord} end`, 12);
    expect(result).toContain(longWord);
    const lines = result.split("\n");
    expect(lines.some((l) => l.includes(longWord))).toBe(true);
  });

  it("embedded newlines are preserved as line breaks in the output", () => {
    const result = wordWrap("a\n\nb", 80);
    const newlineCount = (result.match(/\n/g) ?? []).length;
    expect(newlineCount).toBeGreaterThanOrEqual(2);
    expect(result).toContain("a");
    expect(result).toContain("b");
  });
});

// ---------------------------------------------------------------------------
// formatLlmRecord()
// ---------------------------------------------------------------------------

describe("formatLlmRecord(record, width)", () => {
  const WIDTH = 100;

  it("success case: output contains banner/divider, all key fields, full prompts, and RESPONSE", () => {
    const r = makeLlmRecord({
      timestamp: "2024-06-01T08:30:00.000Z",
      function: "refineQuery",
      model: "my-special-model",
      systemPrompt: "You are an expert researcher.",
      userPrompt: "Research topic: quantum computing",
      response: "some response text",
      inputTokens: 123,
      outputTokens: 456,
      durationMs: 9876,
    });
    const output = formatLlmRecord(r, WIDTH);

    // Banner and divider lines — relaxed width check
    expect(output).toMatch(/={10,}/);
    expect(output).toMatch(/-{10,}/);

    // All key metadata values
    expect(output).toContain("2024-06-01T08:30:00.000Z");
    expect(output).toContain("refineQuery");
    expect(output).toContain("my-special-model");
    expect(output).toContain("9876");
    expect(output).toContain("123");
    expect(output).toContain("456");

    // Prompt sections and content
    expect(output).toContain("SYSTEM PROMPT:");
    expect(output).toContain("You are an expert researcher.");
    expect(output).toContain("USER PROMPT:");
    expect(output).toContain("Research topic: quantum computing");

    // Response section
    expect(output).toContain("RESPONSE:");
    expect(output).toContain("some response text");
  });

  it("error case: ERROR: label and error text present; RESPONSE: absent", () => {
    const r = makeLlmRecord({
      error: "API timeout occurred",
      response: "",
    });
    const output = formatLlmRecord(r, WIDTH);
    expect(output).toContain("ERROR:");
    expect(output).toContain("API timeout occurred");
    expect(output).not.toContain("RESPONSE:");
  });
});

// ---------------------------------------------------------------------------
// formatTavilyRecord()
// ---------------------------------------------------------------------------

describe("formatTavilyRecord(record, width)", () => {
  const WIDTH = 100;

  it("search success: contains banner/divider, QUERY label, query value, result URLs, timestamp", () => {
    const r = makeSearchRecord({
      timestamp: "2024-03-10T09:00:00.000Z",
      query: "my specific search query",
      results: [
        { url: "https://arxiv.org/abs/unique123", title: "Paper" },
        { url: "https://arxiv.org/abs/r2", title: "Result Two" },
      ],
    });
    const output = formatTavilyRecord(r, WIDTH);

    expect(output).toMatch(/={10,}/);
    expect(output).toMatch(/-{10,}/);
    expect(output).toContain("QUERY:");
    expect(output).toContain("my specific search query");
    expect(output).toContain("RESULTS:");
    expect(output).toContain("https://arxiv.org/abs/unique123");
    expect(output).toContain("https://arxiv.org/abs/r2");
    expect(output).toContain("2024-03-10T09:00:00.000Z");
  });

  it("extract success: contains URLS REQUESTED label, URL values, ok/failed counts, durationMs", () => {
    const r = makeExtractRecord({
      urlsRequested: ["https://arxiv.org/abs/extract-test"],
      extractedOk: 3,
      extractedFailed: 2,
      durationMs: 1337,
    });
    const output = formatTavilyRecord(r, WIDTH);

    expect(output).toContain("URLS REQUESTED:");
    expect(output).toContain("https://arxiv.org/abs/extract-test");
    expect(output).toContain("3");
    expect(output).toContain("2");
    expect(output).toContain("1337");
  });

  it("error variant: shows ERROR label and error message", () => {
    const r: TavilyAuditRecord = {
      timestamp: "2024-01-15T12:00:00.000Z",
      function: "search",
      durationMs: 300,
      query: "failing query",
      error: "Tavily rate limited",
    };
    const output = formatTavilyRecord(r, WIDTH);
    expect(output).toContain("ERROR:");
    expect(output).toContain("Tavily rate limited");
  });
});

// ---------------------------------------------------------------------------
// formatReputabilityRecord()
// ---------------------------------------------------------------------------

describe("formatReputabilityRecord(record, width)", () => {
  const WIDTH = 100;

  it("success case: shows banner/divider, timestamp, totalCandidates, blocklisted URLs, classified entries with verdict+reason, kept URLs", () => {
    const r = makeReputabilityRecord({
      timestamp: "2024-07-04T00:00:00.000Z",
      totalCandidates: 5,
      blocklisted: ["https://medium.com/@a/post", "https://reddit.com/r/foo"],
      classified: [
        { url: "https://arxiv.org/abs/2", verdict: "reputable", reason: "peer-reviewed paper" },
      ],
      kept: ["https://arxiv.org/abs/kept1", "https://nature.com/kept2"],
      durationMs: 88,
    });
    const output = formatReputabilityRecord(r, WIDTH);

    expect(output).toMatch(/={10,}/);
    expect(output).toMatch(/-{10,}/);
    expect(output).toContain("2024-07-04T00:00:00.000Z");
    expect(output).toContain("5");
    expect(output).toContain("88");

    expect(output).toContain("BLOCKLISTED:");
    expect(output).toContain("https://medium.com/@a/post");
    expect(output).toContain("https://reddit.com/r/foo");

    expect(output).toContain("CLASSIFIED:");
    expect(output).toContain("https://arxiv.org/abs/2");
    expect(output).toContain("reputable");
    expect(output).toContain("peer-reviewed paper");

    expect(output).toContain("KEPT:");
    expect(output).toContain("https://arxiv.org/abs/kept1");
    expect(output).toContain("https://nature.com/kept2");
  });

  it("error variant: shows ERROR label and error message", () => {
    const r = makeReputabilityRecord({ error: "classifier service unreachable" });
    const output = formatReputabilityRecord(r, WIDTH);
    expect(output).toContain("ERROR:");
    expect(output).toContain("classifier service unreachable");
  });

  it("omits BLOCKLISTED section when blocklisted array is empty", () => {
    const r = makeReputabilityRecord({ blocklisted: [] });
    const output = formatReputabilityRecord(r, WIDTH);
    expect(output).not.toContain("BLOCKLISTED:");
  });

  it("omits CLASSIFIED section when classified array is empty", () => {
    const r = makeReputabilityRecord({ classified: [] });
    const output = formatReputabilityRecord(r, WIDTH);
    expect(output).not.toContain("CLASSIFIED:");
  });

  it("omits KEPT section when kept array is empty", () => {
    const r = makeReputabilityRecord({ kept: [] });
    const output = formatReputabilityRecord(r, WIDTH);
    expect(output).not.toContain("KEPT:");
  });
});
