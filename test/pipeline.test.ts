/**
 * Tests for src/pipeline.ts — run(deps) orchestration function.
 *
 * All external dependencies (tavily, llm, prompts, fs writer) are injected
 * via the PipelineDeps interface. No real network calls, no real filesystem.
 *
 * Owner-approved tightenings applied:
 * - previousQueries list grows across retries; assert length at each refineQuery call
 * - audit logging is the llm module's responsibility — pipeline must not double-log
 * - scoring is now distinct-domain count; no trusted-sites whitelist
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import type {
  TavilyClient,
  LlmClient,
  SearchResult,
  ExtractedDoc,
  ScoredResults,
  AgentConfig,
  RefineInput,
  ArticleInput,
  ClassifyInput,
  ReputabilityAuditRecord,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// Import the pipeline
// ---------------------------------------------------------------------------

const mockMkdir = vi.fn().mockResolvedValue(undefined);
vi.mock("node:fs/promises", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...real,
    mkdir: mockMkdir,
    default: { ...real, mkdir: mockMkdir },
  };
});

const { run } = await import("../src/pipeline.js");
const fs = await import("node:fs/promises");

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: AgentConfig = {
  tavilyApiKey: "tvly-test",
  anthropicApiKey: "sk-ant-test",
  model: "claude-sonnet-4-6",
  minPoints: 3,
  maxRetries: 3,
  articleTargetWords: 500,
  tavilySearchDepth: "advanced",
  tavilyMaxResults: 10,
  outputDir: "output",
};

function makeSearchResult(url: string): SearchResult {
  return { title: "Paper", url, snippet: "Abstract content." };
}

function makeExtractedDoc(url: string, ok = true): ExtractedDoc {
  return ok
    ? { url, ok: true, text: `Full text for ${url}` }
    : { url, ok: false, error: "timeout" };
}

/** Builds a ScoredResults that passes the threshold (points >= 3) */
function makeStrongScored(): ScoredResults {
  return {
    allResults: [
      makeSearchResult("https://arxiv.org/abs/1"),
      makeSearchResult("https://arxiv.org/abs/2"),
      makeSearchResult("https://www.nature.com/articles/001"),
      makeSearchResult("https://ieeexplore.ieee.org/doc/1"),
    ],
    hitsBySite: [
      { site: "arxiv.org", urls: ["https://arxiv.org/abs/1", "https://arxiv.org/abs/2"] },
      { site: "nature.com", urls: ["https://www.nature.com/articles/001"] },
      { site: "ieee.org", urls: ["https://ieeexplore.ieee.org/doc/1"] },
    ],
    points: 3,
    matchedUrls: [
      "https://arxiv.org/abs/1",
      "https://arxiv.org/abs/2",
      "https://www.nature.com/articles/001",
      "https://ieeexplore.ieee.org/doc/1",
    ],
  };
}

/** Builds a ScoredResults that does NOT pass the threshold (points < 3) */
function makeWeakScored(): ScoredResults {
  return {
    allResults: [makeSearchResult("https://arxiv.org/abs/1")],
    hitsBySite: [{ site: "arxiv.org", urls: ["https://arxiv.org/abs/1"] }],
    points: 1,
    matchedUrls: ["https://arxiv.org/abs/1"],
  };
}

// Capture refineQuery call arguments across calls
let refineQueryCalls: RefineInput[] = [];

function makeFakeLlm(overrides: Partial<LlmClient> = {}): LlmClient {
  return {
    craftInitialQuery: vi.fn().mockResolvedValue("initial search query"),
    refineQuery: vi.fn().mockImplementation(async (input: RefineInput) => {
      refineQueryCalls.push(input);
      return "refined search query";
    }),
    writeArticle: vi
      .fn()
      .mockResolvedValue(
        "# Test Article\n\nContent.\n\n## Sources\n1. https://arxiv.org/abs/1"
      ),
    classifySources: vi.fn().mockImplementation(async (input: ClassifyInput) => ({
      verdicts: input.candidates.map((c) => ({
        url: c.url,
        verdict: "reputable" as const,
        reason: "test-default",
      })),
    })),
    ...overrides,
  };
}

function makeFakeTavily(overrides: Partial<TavilyClient> = {}): TavilyClient {
  return {
    search: vi.fn().mockResolvedValue([]),
    extract: vi
      .fn()
      .mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]),
    ...overrides,
  };
}

function makeWrittenFiles(): Map<string, string> {
  return new Map();
}

function makeIo(files: Map<string, string>) {
  return {
    writeFile: vi.fn().mockImplementation(async (p: string, data: string) => {
      files.set(p, data);
    }),
    stdout: vi.fn(),
  };
}

function makeDeps(
  overrides: {
    tavily?: Partial<TavilyClient>;
    llm?: Partial<LlmClient>;
    config?: Partial<AgentConfig>;
    io?: ReturnType<typeof makeIo>;
    askProceedAnyway?: () => Promise<boolean>;
  } = {}
): {
  deps: Parameters<typeof run>[0];
  files: Map<string, string>;
} {
  const files = makeWrittenFiles();
  const io = overrides.io ?? makeIo(files);
  return {
    deps: {
      tavily: makeFakeTavily(overrides.tavily ?? {}),
      llm: makeFakeLlm(overrides.llm ?? {}),
      config: { ...DEFAULT_CONFIG, ...(overrides.config ?? {}) },
      askProceedAnyway: overrides.askProceedAnyway ?? vi.fn().mockResolvedValue(true),
      io,
    },
    files,
  };
}

beforeEach(() => {
  refineQueryCalls = [];
  mockMkdir.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Happy path: score >= 3 on first try
// ---------------------------------------------------------------------------

describe("pipeline.run() — happy path (threshold met on first search)", () => {
  it("returns Article with markdown; writes article.md, sources.json, run log; echoes to stdout", async () => {
    const strongScored = makeStrongScored();
    const files = makeWrittenFiles();
    const io = makeIo(files);

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(strongScored.allResults),
        extract: vi.fn().mockResolvedValue(
          strongScored.matchedUrls.map((u) => makeExtractedDoc(u))
        ),
      },
      io,
    });

    const article = await run(deps, "test topic");
    expect(article).not.toBeNull();
    expect(article!.markdown).toContain("#");
    expect(article!.weak).toBe(false);

    const paths = [...files.keys()];
    expect(paths.some((p) => p.endsWith("article.md"))).toBe(true);
    expect(paths.some((p) => p.endsWith("sources.json"))).toBe(true);
    expect(paths.some((p) => p.includes("run-") && p.endsWith(".log"))).toBe(true);

    expect(io.stdout).toHaveBeenCalled();
    const stdoutArg = (io.stdout as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(stdoutArg.length).toBeGreaterThan(0);
  });

  it("calls extract with all parseable matched URLs", async () => {
    const strongScored = makeStrongScored();
    const mockExtract = vi.fn().mockResolvedValue(
      strongScored.matchedUrls.map((u) => makeExtractedDoc(u))
    );

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(strongScored.allResults),
        extract: mockExtract,
      },
    });

    await run(deps, "test topic");

    expect(mockExtract).toHaveBeenCalledOnce();
    const extractedUrls = mockExtract.mock.calls[0]![0] as string[];
    expect(extractedUrls.length).toBeGreaterThan(0);
    for (const url of extractedUrls) {
      expect(() => new URL(url)).not.toThrow();
    }
  });

  it("calls writeArticle with the topic and only ok=true docs", async () => {
    const strongScored = makeStrongScored();
    const fakeLlm = makeFakeLlm();
    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(strongScored.allResults),
        extract: vi.fn().mockResolvedValue(
          strongScored.matchedUrls.map((u) => makeExtractedDoc(u))
        ),
      },
      llm: fakeLlm,
    });

    await run(deps, "test topic");

    expect(fakeLlm.writeArticle).toHaveBeenCalledOnce();
    const articleInput = (fakeLlm.writeArticle as ReturnType<typeof vi.fn>).mock.calls[0]![0] as ArticleInput;
    expect(articleInput.topic).toBe("test topic");
    for (const doc of articleInput.docs) {
      expect(doc.ok).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Retry path: score < 3 on first search, succeeds on retry
// ---------------------------------------------------------------------------

describe("pipeline.run() — retry path (threshold met after refinement)", () => {
  it("calls refineQuery when first search score is below threshold", async () => {
    const weakResults = makeWeakScored().allResults;
    const strongResults = makeStrongScored().allResults;

    const mockSearch = vi
      .fn()
      .mockResolvedValueOnce(weakResults)
      .mockResolvedValue(strongResults);

    const fakeLlm = makeFakeLlm();
    const { deps } = makeDeps({
      tavily: {
        search: mockSearch,
        extract: vi.fn().mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]),
      },
      llm: fakeLlm,
    });

    await run(deps, "test topic");
    expect(fakeLlm.refineQuery).toHaveBeenCalled();
    expect(deps.askProceedAnyway).not.toHaveBeenCalled();
  });

  it("passes previousQueries: [initialQuery] to refineQuery on first retry; list grows on second retry", async () => {
    const weakResults = makeWeakScored().allResults;
    const strongResults = makeStrongScored().allResults;

    // Three calls: weak, weak, strong
    const mockSearch = vi
      .fn()
      .mockResolvedValueOnce(weakResults)
      .mockResolvedValueOnce(weakResults)
      .mockResolvedValue(strongResults);

    const fakeLlm = makeFakeLlm();
    const { deps } = makeDeps({
      tavily: {
        search: mockSearch,
        extract: vi.fn().mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]),
      },
      llm: fakeLlm,
    });

    await run(deps, "test topic");

    expect(refineQueryCalls.length).toBeGreaterThanOrEqual(2);
    // First refineQuery call: previousQueries has 1 entry (the initial query)
    expect(refineQueryCalls[0]!.previousQueries).toHaveLength(1);
    expect(refineQueryCalls[0]!.previousQueries[0]).toBe("initial search query");
    // Second refineQuery call: previousQueries has 2 entries
    expect(refineQueryCalls[1]!.previousQueries).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Exhaustion path: MAX_RETRIES hit, all weak
// ---------------------------------------------------------------------------

describe("pipeline.run() — exhaustion path (all retries exhausted)", () => {
  it("calls askProceedAnyway; proceeds with weak=true when user says yes; calls extract", async () => {
    const weakResults = makeWeakScored().allResults;
    const mockExtract = vi.fn().mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]);

    const { deps } = makeDeps({
      tavily: { search: vi.fn().mockResolvedValue(weakResults), extract: mockExtract },
      askProceedAnyway: vi.fn().mockResolvedValue(true),
    });

    const article = await run(deps, "test topic");
    expect(deps.askProceedAnyway).toHaveBeenCalled();
    expect(article).not.toBeNull();
    expect(article!.weak).toBe(true);
    expect(mockExtract).toHaveBeenCalled();
  });

  it("abort path: returns null, writes nothing, does not call extract or writeArticle", async () => {
    const weakResults = makeWeakScored().allResults;
    const files = makeWrittenFiles();
    const io = makeIo(files);
    const mockExtract = vi.fn();
    const fakeLlm = makeFakeLlm();

    const { deps } = makeDeps({
      tavily: { search: vi.fn().mockResolvedValue(weakResults), extract: mockExtract },
      llm: fakeLlm,
      io,
      askProceedAnyway: vi.fn().mockResolvedValue(false),
    });

    const article = await run(deps, "test topic");
    expect(article).toBeNull();
    expect(files.size).toBe(0);
    expect(mockExtract).not.toHaveBeenCalled();
    expect(fakeLlm.writeArticle).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Exact retry count before askProceedAnyway
// ---------------------------------------------------------------------------

describe("pipeline.run() — exact retry count before askProceedAnyway", () => {
  it("calls refineQuery exactly maxRetries times before asking the user to proceed", async () => {
    const weakResults = makeWeakScored().allResults;
    const fakeLlm = makeFakeLlm();

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(weakResults),
        extract: vi.fn().mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]),
      },
      llm: fakeLlm,
      askProceedAnyway: vi.fn().mockResolvedValue(true),
    });

    await run(deps, "test topic");

    expect(refineQueryCalls).toHaveLength(DEFAULT_CONFIG.maxRetries);
    expect(deps.askProceedAnyway).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// craftInitialQuery failure → pipeline uses raw topic as first query
// ---------------------------------------------------------------------------

describe("pipeline.run() — craftInitialQuery failure fallback", () => {
  it("uses the raw topic as the first search query when craftInitialQuery returns the topic fallback", async () => {
    const topic = "test topic";
    const strongResults = makeStrongScored().allResults;
    const mockSearch = vi.fn().mockResolvedValue(strongResults);

    const fakeLlm = makeFakeLlm({
      craftInitialQuery: vi.fn().mockResolvedValue(topic),
    });

    const { deps } = makeDeps({
      tavily: {
        search: mockSearch,
        extract: vi.fn().mockResolvedValue(strongResults.slice(0, 2).map((r) => makeExtractedDoc(r.url))),
      },
      llm: fakeLlm,
    });

    await run(deps, topic);

    expect(mockSearch).toHaveBeenCalled();
    const firstSearchQuery = mockSearch.mock.calls[0]![0] as string;
    expect(firstSearchQuery).toBe(topic);
  });
});

// ---------------------------------------------------------------------------
// Edge case: all extractions fail
// ---------------------------------------------------------------------------

describe("pipeline.run() — all extractions fail", () => {
  it("throws when every extracted doc has ok=false", async () => {
    const strongResults = makeStrongScored().allResults;
    const allFailedExtract: ExtractedDoc[] = [
      { url: "https://arxiv.org/abs/1", ok: false, error: "timeout" },
      { url: "https://nature.com/articles/001", ok: false, error: "forbidden" },
    ];

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(strongResults),
        extract: vi.fn().mockResolvedValue(allFailedExtract),
      },
    });

    await expect(run(deps, "test topic")).rejects.toThrow(
      /all extraction.*fail|no extractable/i
    );
  });
});

// ---------------------------------------------------------------------------
// Slug collision: re-running same topic overwrites article.md and sources.json
// ---------------------------------------------------------------------------

describe("pipeline.run() — slug collision behavior", () => {
  it("overwrites article.md on second run with same topic (idempotent folder reuse)", async () => {
    const strongResults = makeStrongScored().allResults;
    const files = makeWrittenFiles();
    const io = makeIo(files);

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(strongResults),
        extract: vi.fn().mockResolvedValue(strongResults.slice(0, 2).map((r) => makeExtractedDoc(r.url))),
      },
      io,
    });

    await run(deps, "test topic");
    const articlePathAfterFirst = [...files.keys()].find((p) =>
      p.endsWith("article.md")
    );
    files.set(articlePathAfterFirst!, "OLD CONTENT");

    await run(deps, "test topic");
    const newContent = files.get(articlePathAfterFirst!);
    expect(newContent).not.toBe("OLD CONTENT");
  });
});

// ---------------------------------------------------------------------------
// Reputability filter
// ---------------------------------------------------------------------------

describe("reputability filter", () => {
  const tempFiles: string[] = [];

  afterEach(async () => {
    for (const f of tempFiles.splice(0)) {
      await fs.unlink(f).catch(() => undefined);
    }
  });

  function uniqueAuditPath(): string {
    const p = path.join(
      os.tmpdir(),
      `pipeline-search-audit-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`
    );
    tempFiles.push(p);
    return p;
  }

  it("blocklist path: blocklisted URL excluded from classifySources candidates and extract call", async () => {
    const mediumUrl = "https://medium.com/@x/post";
    const arxivUrl = "https://arxiv.org/abs/1";
    const natureUrl = "https://www.nature.com/articles/001";

    const searchResults: SearchResult[] = [
      { title: "Medium post", url: mediumUrl, snippet: "A blog post." },
      { title: "Arxiv paper", url: arxivUrl, snippet: "A great paper." },
      { title: "Nature article", url: natureUrl, snippet: "Nature content." },
    ];

    const classifyFn = vi.fn().mockImplementation(async (input: ClassifyInput) => ({
      verdicts: input.candidates.map((c) => ({
        url: c.url,
        verdict: "reputable" as const,
        reason: "reputable source",
      })),
    }));

    const fakeLlm = makeFakeLlm({ classifySources: classifyFn });
    const mockExtract = vi.fn().mockImplementation(async (urls: string[]) =>
      urls.map((u) => makeExtractedDoc(u))
    );

    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(searchResults),
        extract: mockExtract,
      },
      llm: fakeLlm,
    });
    (deps.config as AgentConfig).minPoints = 1;

    await run(deps, "test topic");

    expect(classifyFn).toHaveBeenCalledOnce();
    const classifyInput = classifyFn.mock.calls[0]![0] as ClassifyInput;
    const candidateUrls = classifyInput.candidates.map((c) => c.url);
    expect(candidateUrls).not.toContain(mediumUrl);
    expect(candidateUrls).toContain(arxivUrl);
    expect(candidateUrls).toContain(natureUrl);

    const extractedUrls: string[] = mockExtract.mock.calls[0]![0] as string[];
    expect(extractedUrls).not.toContain(mediumUrl);
  });

  it("classifier rejection path: blog verdict URL dropped from extract and final sources", async () => {
    const blogUrl = "https://arxiv.org/abs/blog-like";
    const reputableUrl = "https://nature.com/article-1";
    const reputable2Url = "https://ieeexplore.ieee.org/doc/2";

    const searchResults: SearchResult[] = [
      { title: "Blog post", url: blogUrl, snippet: "Some blog content." },
      { title: "Nature", url: reputableUrl, snippet: "Nature content." },
      { title: "IEEE", url: reputable2Url, snippet: "IEEE content." },
    ];

    const classifyFn = vi.fn().mockImplementation(async (input: ClassifyInput) => ({
      verdicts: input.candidates.map((c) => ({
        url: c.url,
        verdict: c.url === blogUrl ? ("blog" as const) : ("reputable" as const),
        reason: c.url === blogUrl ? "personal blog" : "peer-reviewed",
      })),
    }));

    const mockExtract = vi.fn().mockImplementation(async (urls: string[]) =>
      urls.map((u) => makeExtractedDoc(u))
    );

    const fakeLlm = makeFakeLlm({ classifySources: classifyFn });
    const { deps } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(searchResults),
        extract: mockExtract,
      },
      llm: fakeLlm,
    });
    (deps.config as AgentConfig).minPoints = 1;

    const article = await run(deps, "test topic");
    expect(article).not.toBeNull();

    const extractedUrls: string[] = mockExtract.mock.calls[0]![0] as string[];
    expect(extractedUrls).not.toContain(blogUrl);

    const sourceUrls = article!.sources.map((s) => s.url);
    expect(sourceUrls).not.toContain(blogUrl);
  });

  it("all rejected path: blocklist + classifier drop everything → score=0 → refineQuery called", async () => {
    const mediumUrl = "https://medium.com/@y/another-post";
    const otherUrl = "https://someforumsite.io/post/123";

    const searchResults: SearchResult[] = [
      { title: "Medium post", url: mediumUrl, snippet: "Blog content." },
      { title: "Forum post", url: otherUrl, snippet: "Forum content." },
    ];

    const strongResults = makeStrongScored().allResults;

    const classifyFn = vi.fn().mockImplementation(async (input: ClassifyInput) => ({
      verdicts: input.candidates.map((c) => ({
        url: c.url,
        verdict: "other" as const,
        reason: "forum post",
      })),
    }));

    const mockSearch = vi
      .fn()
      .mockResolvedValueOnce(searchResults)
      .mockResolvedValue(strongResults);

    const fakeLlm = makeFakeLlm({ classifySources: classifyFn });
    const { deps } = makeDeps({
      tavily: {
        search: mockSearch,
        extract: vi.fn().mockResolvedValue([makeExtractedDoc("https://arxiv.org/abs/1")]),
      },
      llm: fakeLlm,
    });

    await run(deps, "test topic");
    expect(fakeLlm.refineQuery).toHaveBeenCalled();
  });

  it("reputability audit written when searchAuditLogPath is provided", async () => {
    const auditPath = uniqueAuditPath();

    const arxivUrl = "https://arxiv.org/abs/1";
    const mediumUrl = "https://medium.com/@z/post";
    const natureUrl = "https://www.nature.com/articles/002";

    const searchResults: SearchResult[] = [
      { title: "Arxiv", url: arxivUrl, snippet: "Paper." },
      { title: "Medium", url: mediumUrl, snippet: "Blog." },
      { title: "Nature", url: natureUrl, snippet: "Article." },
    ];

    const classifyFn = vi.fn().mockImplementation(async (input: ClassifyInput) => ({
      verdicts: input.candidates.map((c) => ({
        url: c.url,
        verdict: "reputable" as const,
        reason: "peer-reviewed",
      })),
    }));

    const fakeLlm = makeFakeLlm({ classifySources: classifyFn });
    const { deps, files } = makeDeps({
      tavily: {
        search: vi.fn().mockResolvedValue(searchResults),
        extract: vi.fn().mockImplementation(async (urls: string[]) =>
          urls.map((u) => makeExtractedDoc(u))
        ),
      },
      llm: fakeLlm,
    });
    (deps as Parameters<typeof run>[0]).searchAuditLogPath = auditPath;
    (deps.config as AgentConfig).minPoints = 1;

    await run(deps, "test topic");

    const raw = await fs.readFile(auditPath, "utf-8");
    const lines = raw.trim().split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(1);

    const records = lines.map((l) => JSON.parse(l) as ReputabilityAuditRecord);
    const repRecord = records.find((r) => r.function === "reputabilityFilter");
    expect(repRecord).toBeDefined();
    expect(repRecord!.function).toBe("reputabilityFilter");
    expect(repRecord!.totalCandidates).toBe(3);
    expect(repRecord!.blocklisted).toContain(mediumUrl);
    expect(repRecord!.classified.some((c) => c.url === arxivUrl)).toBe(true);
    expect(repRecord!.classified.some((c) => c.url === natureUrl)).toBe(true);
    expect(repRecord!.kept).toContain(arxivUrl);
    expect(repRecord!.kept).toContain(natureUrl);

    void files;
  });

  it("classifier failure fallback: classifySources rejects → stderr warning → all blocklist-clean candidates kept → run resolves with Article", async () => {
    const auditPath = uniqueAuditPath();

    const arxivUrl = "https://arxiv.org/abs/classifier-fail-1";
    const natureUrl = "https://www.nature.com/articles/classifier-fail-2";
    const ieeeUrl = "https://ieeexplore.ieee.org/doc/classifier-fail-3";

    const searchResults: SearchResult[] = [
      { title: "Arxiv paper", url: arxivUrl, snippet: "Abstract." },
      { title: "Nature article", url: natureUrl, snippet: "Nature." },
      { title: "IEEE paper", url: ieeeUrl, snippet: "IEEE." },
    ];

    const throwingClassify = vi.fn().mockRejectedValue(new Error("classifier boom"));
    const fakeLlm = makeFakeLlm({ classifySources: throwingClassify });

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      const { deps } = makeDeps({
        tavily: {
          search: vi.fn().mockResolvedValue(searchResults),
          extract: vi.fn().mockImplementation(async (urls: string[]) =>
            urls.map((u) => makeExtractedDoc(u))
          ),
        },
        llm: fakeLlm,
      });
      (deps as Parameters<typeof run>[0]).searchAuditLogPath = auditPath;

      const article = await run(deps, "test topic");

      expect(article).not.toBeNull();
      expect(article!.weak).toBe(false);

      const stderrOutput = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderrOutput).toMatch(/reputability classifier failed/i);

      expect(fakeLlm.refineQuery).not.toHaveBeenCalled();

      const raw = await fs.readFile(auditPath, "utf-8");
      const records = raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as ReputabilityAuditRecord);
      const repRecord = records.find((r) => r.function === "reputabilityFilter");
      expect(repRecord).toBeDefined();
      expect(repRecord!.error).toMatch(/classifier boom/);
      expect(repRecord!.kept).toContain(arxivUrl);
      expect(repRecord!.kept).toContain(natureUrl);
      expect(repRecord!.kept).toContain(ieeeUrl);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
