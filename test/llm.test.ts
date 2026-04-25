/**
 * Tests for src/llm.ts
 *
 * Uses vi.mock('@anthropic-ai/sdk') to stub the Anthropic SDK.
 * The audited() wrapper tests write to os.tmpdir() and read back the JSONL.
 *
 * Owner-approved tightenings applied:
 * - LlmAuditRecord.inputTokens and outputTokens are REQUIRED (always present)
 * - No redaction — full prompts/responses are logged
 * - refineQuery receives previousQueries and tests assert list grows across retries
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import type { LlmAuditRecord, ClassifyInput } from "../src/types.js";

// ---------------------------------------------------------------------------
// Mock node:fs/promises so we can intercept appendFile in specific tests.
// ---------------------------------------------------------------------------

let appendFileOverride: ((...args: unknown[]) => Promise<void>) | null = null;

vi.mock("node:fs/promises", async () => {
  const real: Record<string, unknown> = await vi.importActual("node:fs/promises");
  return {
    ...real,
    appendFile: (...args: unknown[]): Promise<void> => {
      if (appendFileOverride !== null) {
        return appendFileOverride(...args);
      }
      return (real["appendFile"] as (...a: unknown[]) => Promise<void>)(...args);
    },
  };
});

const fs = await import("node:fs/promises");

// ---------------------------------------------------------------------------
// Mock @anthropic-ai/sdk
// ---------------------------------------------------------------------------

const mockCreate = vi.fn();

vi.mock("@anthropic-ai/sdk", () => {
  return {
    default: class MockAnthropic {
      messages = { create: mockCreate };
    },
    Anthropic: class MockAnthropic {
      messages = { create: mockCreate };
    },
  };
});

// ---------------------------------------------------------------------------
// Import after mock registration
// ---------------------------------------------------------------------------

const { createLlmClient } = await import("../src/llm.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSuccessResponse(text: string, inputTokens = 42, outputTokens = 88) {
  return {
    content: [{ type: "text", text }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function makeTempAuditPath(): string {
  return path.join(os.tmpdir(), `llm-audit-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
}

async function readAuditRecords(filePath: string): Promise<LlmAuditRecord[]> {
  const content = await fs.readFile(filePath, "utf-8");
  return content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LlmAuditRecord);
}

// ---------------------------------------------------------------------------
// craftInitialQuery()
// ---------------------------------------------------------------------------

describe("LlmClient.craftInitialQuery()", () => {
  let auditPath: string;

  beforeEach(() => {
    auditPath = makeTempAuditPath();
    mockCreate.mockReset();
  });

  afterEach(async () => {
    try { await fs.unlink(auditPath); } catch { /* ignore */ }
  });

  it("system prompt contains librarian/scientist persona and topic appears in user message", async () => {
    mockCreate.mockResolvedValue(
      makeSuccessResponse("retrieval augmented generation benchmarks")
    );
    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    await client.craftInitialQuery("CRISPR gene editing");

    expect(mockCreate).toHaveBeenCalledOnce();
    const callArgs = mockCreate.mock.calls[0]![0] as {
      system: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(callArgs.system.toLowerCase()).toMatch(/librarian|scientist|research/);
    const userMessage = callArgs.messages.find((m) => m.role === "user");
    expect(userMessage?.content).toContain("CRISPR gene editing");
  });

  it("returns trimmed assistant text from response", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("  trimmed query  \n"));
    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.craftInitialQuery("test topic");
    expect(result).toBe("trimmed query");
  });

  it("falls back to raw topic and warns on stderr when LLM call throws", async () => {
    mockCreate.mockRejectedValue(new Error("API overloaded"));
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.craftInitialQuery("fallback topic");

    expect(result).toBe("fallback topic");
    const combined = stderrWrites.join("");
    expect(combined).toMatch(/Warning.*query.*fail|query-crafting.*fail/i);
    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// refineQuery()
// ---------------------------------------------------------------------------

describe("LlmClient.refineQuery()", () => {
  let auditPath: string;

  beforeEach(() => {
    auditPath = makeTempAuditPath();
    mockCreate.mockReset();
  });

  afterEach(async () => {
    try { await fs.unlink(auditPath); } catch { /* ignore */ }
  });

  it("returns trimmed query string; passes originalTopic and all previousQueries in user message", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("advanced RAG evaluation metrics NLP 2024"));
    const previousQueries = ["first query", "second query"];

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.refineQuery({
      originalTopic: "RAG evaluation",
      previousQueries,
      lastScore: 1,
      lastHits: [],
    });

    expect(result).toBe("advanced RAG evaluation metrics NLP 2024");

    const callArgs = mockCreate.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMessage = callArgs.messages.find((m) => m.role === "user");
    expect(userMessage?.content).toContain("RAG evaluation");
    expect(userMessage?.content).toContain("first query");
    expect(userMessage?.content).toContain("second query");
  });

  it("previousQueries list grows: second call receives both prior queries", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("refined v2"));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);

    await client.refineQuery({
      originalTopic: "topic",
      previousQueries: ["query-1"],
      lastScore: 1,
      lastHits: [],
    });

    mockCreate.mockReset();
    mockCreate.mockResolvedValue(makeSuccessResponse("refined v3"));

    await client.refineQuery({
      originalTopic: "topic",
      previousQueries: ["query-1", "query-2"],
      lastScore: 1,
      lastHits: [],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMessage = callArgs.messages.find((m) => m.role === "user");
    expect(userMessage?.content).toContain("query-1");
    expect(userMessage?.content).toContain("query-2");
  });
});

// ---------------------------------------------------------------------------
// writeArticle()
// ---------------------------------------------------------------------------

describe("LlmClient.writeArticle()", () => {
  let auditPath: string;

  beforeEach(() => {
    auditPath = makeTempAuditPath();
    mockCreate.mockReset();
  });

  afterEach(async () => {
    try { await fs.unlink(auditPath); } catch { /* ignore */ }
  });

  it("returns non-empty markdown; topic and source URLs appear in user message", async () => {
    const markdown = "# RAG Evaluation\n\nSome content here.\n\n## Sources\n1. https://arxiv.org/abs/123";
    mockCreate.mockResolvedValue(makeSuccessResponse(markdown));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.writeArticle({
      topic: "photosynthesis in C4 plants",
      targetWords: 500,
      docs: [
        { url: "https://arxiv.org/abs/001", ok: true, text: "Content A" },
        { url: "https://dl.acm.org/doi/abc", ok: true, text: "Content B" },
      ],
    });

    expect(result.length).toBeGreaterThan(0);
    expect(result).toContain("#");

    const callArgs = mockCreate.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const userMessage = callArgs.messages.find((m) => m.role === "user");
    expect(userMessage?.content).toContain("photosynthesis in C4 plants");
    expect(userMessage?.content).toContain("https://arxiv.org/abs/001");
    expect(userMessage?.content).toContain("https://dl.acm.org/doi/abc");
  });

  it("system or user prompt instructs the model to emit inline citations like [1]", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("# Article\n\nContent [1].\n\n## Sources\n1. https://arxiv.org/abs/1"));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    await client.writeArticle({
      topic: "test topic",
      targetWords: 500,
      docs: [{ url: "https://arxiv.org/abs/1", ok: true, text: "Some content" }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as {
      system: string;
      messages: Array<{ role: string; content: string }>;
    };
    const combinedPrompt = (callArgs.system ?? "") + " " + (callArgs.messages.map((m) => m.content).join(" "));
    expect(combinedPrompt).toMatch(/\[1\]|inline cit/i);
  });
});

// ---------------------------------------------------------------------------
// audited() wrapper — JSONL audit log tests
// ---------------------------------------------------------------------------

describe("LlmClient audited() wrapper — audit log behavior", () => {
  let auditPath: string;

  beforeEach(() => {
    auditPath = makeTempAuditPath();
    mockCreate.mockReset();
  });

  afterEach(async () => {
    try { await fs.unlink(auditPath); } catch { /* ignore */ }
  });

  it("success shape: one JSONL line with function, response, inputTokens, outputTokens, model, userPrompt containing topic", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("my query", 42, 88));

    const client = createLlmClient("sk-ant-test", "my-test-model", auditPath);
    await client.craftInitialQuery("my secret topic");

    const records = await readAuditRecords(auditPath);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record!.function).toBe("craftInitialQuery");
    expect(record!.response).toBeTruthy();
    expect(record!.error).toBeUndefined();
    expect(typeof record!.inputTokens).toBe("number");
    expect(typeof record!.outputTokens).toBe("number");
    expect(record!.inputTokens).toBe(42);
    expect(record!.outputTokens).toBe(88);
    expect(record!.model).toBe("my-test-model");
    expect(record!.systemPrompt).toBeTruthy();
    expect(record!.userPrompt).toBeTruthy();
    expect(record!.userPrompt).toContain("my secret topic");
  });

  it("failure shape: error field populated, response falsy, inputTokens and outputTokens are numbers", async () => {
    mockCreate.mockRejectedValue(new Error("Model overloaded"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    await client.craftInitialQuery("error topic");

    const records = await readAuditRecords(auditPath);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record!.error).toBeTruthy();
    expect(record!.response).toBeFalsy();
    expect(typeof record!.inputTokens).toBe("number");
    expect(typeof record!.outputTokens).toBe("number");

    stderrSpy.mockRestore();
  });

  it("three calls → three JSONL lines with correct function names", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("q", 5, 10));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    await client.craftInitialQuery("topic 1");
    await client.refineQuery({
      originalTopic: "topic 1",
      previousQueries: ["q1"],
      lastScore: 1,
      lastHits: [],
    });
    await client.writeArticle({
      topic: "topic 1",
      targetWords: 500,
      docs: [{ url: "https://arxiv.org/abs/1", ok: true, text: "text" }],
    });

    const records = await readAuditRecords(auditPath);
    expect(records).toHaveLength(3);
    expect(records[0]!.function).toBe("craftInitialQuery");
    expect(records[1]!.function).toBe("refineQuery");
    expect(records[2]!.function).toBe("writeArticle");
  });

  it("swallows audit-write failure and still returns LLM result; warns on stderr", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("final query result", 10, 20));

    appendFileOverride = () => Promise.reject(new Error("disk full"));

    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
      const result = await client.craftInitialQuery("test topic");

      expect(result).toBe("final query result");

      const combined = stderrWrites.join("");
      expect(combined.length).toBeGreaterThan(0);
    } finally {
      appendFileOverride = null;
      stderrSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// classifySources() — Task E
// ---------------------------------------------------------------------------

describe("LlmClient.classifySources()", () => {
  let auditPath: string;

  beforeEach(() => {
    auditPath = makeTempAuditPath();
    mockCreate.mockReset();
  });

  afterEach(async () => {
    const txtPath = path.join(path.dirname(auditPath), "llm-audit.txt");
    for (const f of [auditPath, txtPath]) {
      try { await fs.unlink(f); } catch { /* ignore */ }
    }
  });

  function makeClassifyInput(overrides: Partial<ClassifyInput> = {}): ClassifyInput {
    return {
      topic: "RAG evaluation",
      candidates: [
        { url: "https://arxiv.org/abs/1", title: "RAG Paper", snippet: "Abstract of RAG paper." },
        { url: "https://nature.com/article", title: "Nature Article", snippet: "Nature content." },
      ],
      ...overrides,
    };
  }

  it("valid JSON response → returns correct ClassifyResult with parsed verdicts", async () => {
    const jsonResponse = JSON.stringify({
      verdicts: [
        { url: "https://arxiv.org/abs/1", verdict: "reputable", reason: "peer-reviewed" },
        { url: "https://nature.com/article", verdict: "reputable", reason: "established publisher" },
      ],
    });
    mockCreate.mockResolvedValue(makeSuccessResponse(jsonResponse, 50, 80));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.classifySources(makeClassifyInput());

    expect(result.verdicts).toHaveLength(2);
    expect(result.verdicts[0]!.url).toBe("https://arxiv.org/abs/1");
    expect(result.verdicts[0]!.verdict).toBe("reputable");
    expect(result.verdicts[0]!.reason).toBe("peer-reviewed");
  });

  it("markdown-fenced JSON response → fences stripped, JSON parsed correctly", async () => {
    const jsonContent = JSON.stringify({
      verdicts: [
        { url: "https://arxiv.org/abs/1", verdict: "reputable", reason: "academic" },
        { url: "https://nature.com/article", verdict: "news", reason: "general interest" },
      ],
    });
    const fencedResponse = `\`\`\`json\n${jsonContent}\n\`\`\``;
    mockCreate.mockResolvedValue(makeSuccessResponse(fencedResponse, 60, 100));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.classifySources(makeClassifyInput());

    expect(result.verdicts).toHaveLength(2);
    expect(result.verdicts[0]!.verdict).toBe("reputable");
    expect(result.verdicts[1]!.verdict).toBe("news");
  });

  it("malformed JSON → fallback: all candidates get verdict 'other'; stderr warning written", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("this is not valid json {{{{", 30, 10));

    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const input = makeClassifyInput();
    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.classifySources(input);

    expect(result.verdicts).toHaveLength(input.candidates.length);
    for (const v of result.verdicts) {
      expect(v.verdict).toBe("other");
      expect(v.reason).toMatch(/unparseable|classifier output/i);
    }

    const combined = stderrWrites.join("");
    expect(combined).toMatch(/Warning.*classif.*unparseable|classifySources.*unparseable/i);

    stderrSpy.mockRestore();
  });

  it("LLM call throws → audit record contains function=classifySources and error field; error propagates", async () => {
    mockCreate.mockRejectedValue(new Error("model overload"));
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);

    await expect(client.classifySources(makeClassifyInput())).rejects.toThrow("model overload");

    const records = await readAuditRecords(auditPath);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record!.function).toBe("classifySources");
    expect(record!.error).toBeTruthy();
    expect(record!.error).toContain("model overload");

    stderrSpy.mockRestore();
  });

  it("verdict with unknown value is coerced to 'other'", async () => {
    const jsonResponse = JSON.stringify({
      verdicts: [
        { url: "https://arxiv.org/abs/1", verdict: "unknown-verdict-value", reason: "test" },
      ],
    });
    mockCreate.mockResolvedValue(makeSuccessResponse(jsonResponse, 20, 30));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditPath);
    const result = await client.classifySources(makeClassifyInput({
      candidates: [{ url: "https://arxiv.org/abs/1", title: "Paper", snippet: "Snippet." }],
    }));

    expect(result.verdicts[0]!.verdict).toBe("other");
  });
});

// ---------------------------------------------------------------------------
// Sidecar .txt audit file — Task F (LLM side)
// ---------------------------------------------------------------------------

describe("LlmClient sidecar .txt audit file", () => {
  let auditDir: string;
  let auditJsonlPath: string;
  let auditTxtPath: string;

  beforeEach(async () => {
    auditDir = path.join(os.tmpdir(), `llm-sidecar-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(auditDir, { recursive: true });
    auditJsonlPath = path.join(auditDir, "llm-audit.jsonl");
    auditTxtPath = path.join(auditDir, "llm-audit.txt");
    mockCreate.mockReset();
  });

  afterEach(async () => {
    for (const f of [auditJsonlPath, auditTxtPath]) {
      await fs.unlink(f).catch(() => undefined);
    }
    await fs.rmdir(auditDir).catch(() => undefined);
  });

  it("writes sibling .txt on successful call; txt contains SYSTEM PROMPT:, USER PROMPT:, topic text, and appends across calls", async () => {
    mockCreate.mockResolvedValue(makeSuccessResponse("q", 5, 5));

    const client = createLlmClient("sk-ant-test", "claude-sonnet-4-6", auditJsonlPath);
    await client.craftInitialQuery("unique sidecar topic identifier");
    await client.refineQuery({
      originalTopic: "unique sidecar topic identifier",
      previousQueries: ["unique sidecar topic identifier"],
      lastScore: 1,
      lastHits: [],
    });

    const stat = await fs.stat(auditTxtPath);
    expect(stat.isFile()).toBe(true);

    const txtContent = await fs.readFile(auditTxtPath, "utf-8");
    expect(txtContent).toContain("SYSTEM PROMPT:");
    expect(txtContent).toContain("USER PROMPT:");
    expect(txtContent).toContain("unique sidecar topic identifier");
    // Both function names appear because we made two calls
    expect(txtContent).toContain("craftInitialQuery");
    expect(txtContent).toContain("refineQuery");
  });
});
