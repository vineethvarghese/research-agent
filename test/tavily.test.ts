/**
 * Tests for src/tavily.ts
 *
 * Uses vi.spyOn(globalThis, 'fetch') to mock network calls.
 * Does NOT call the real Tavily API.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createTavilyClient } from "../src/tavily.js";
import searchFixture from "./fixtures/tavily-search-response.json" assert { type: "json" };
import extractFixture from "./fixtures/tavily-extract-response.json" assert { type: "json" };

const FAKE_API_KEY = "tvly-test-key-12345";
const TAVILY_BASE = "https://api.tavily.com";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Shape-flexible header reader.
 * Accepts a Headers instance, a plain-object record, or a string[][] tuple array.
 */
function readHeader(h: unknown, key: string): string | null {
  if (h == null) return null;
  if (h instanceof Headers) return h.get(key);
  if (Array.isArray(h)) {
    const lower = key.toLowerCase();
    const entry = (h as string[][]).find((pair) => {
      const k = pair[0];
      return k !== undefined && k.toLowerCase() === lower;
    });
    return entry?.[1] ?? null;
  }
  const obj = h as Record<string, string>;
  return obj[key] ?? obj[key.toLowerCase()] ?? obj[key.toUpperCase()] ?? null;
}

// ---------------------------------------------------------------------------
// search()
// ---------------------------------------------------------------------------

describe("TavilyClient.search()", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends correctly-shaped POST to /search: method, endpoint, api_key, query, depth, Content-Type", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(makeJsonResponse(searchFixture));

    const client = createTavilyClient(FAKE_API_KEY);
    await client.search("RAG evaluation benchmarks", { depth: "advanced", maxResults: 10 });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(`${TAVILY_BASE}/search`);
    expect((init as RequestInit).method).toBe("POST");

    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.api_key).toBe(FAKE_API_KEY);
    expect(body.query).toBe("RAG evaluation benchmarks");
    expect(body.search_depth).toBe("advanced");
    expect(body.max_results).toBe(10);

    const contentType = readHeader((init as RequestInit).headers, "Content-Type");
    expect(contentType?.toLowerCase()).toContain("application/json");
  });

  it("parses the response into SearchResult[] with score and publishedDate mapped", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      makeJsonResponse(searchFixture)
    );

    const client = createTavilyClient(FAKE_API_KEY);
    const results = await client.search("RAG evaluation");

    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBe(searchFixture.results.length);

    const first = results[0]!;
    expect(first.url).toBe(searchFixture.results[0]!.url);
    expect(first.title).toBe(searchFixture.results[0]!.title);
    expect(first.snippet).toBe(searchFixture.results[0]!.content);
    expect(first.score).toBe(searchFixture.results[0]!.score);
    expect(first.publishedDate).toBe(searchFixture.results[0]!.published_date);
  });

  it("throws on HTTP 4xx with status code in message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      makeJsonResponse({ error: "Unauthorized" }, 401)
    );
    const client = createTavilyClient(FAKE_API_KEY);
    await expect(client.search("test")).rejects.toThrow(/401/);
  });

  it("throws on network failure", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("Failed to fetch")
    );
    const client = createTavilyClient(FAKE_API_KEY);
    await expect(client.search("test")).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// extract()
// ---------------------------------------------------------------------------

describe("TavilyClient.extract()", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends correctly-shaped POST to /extract: endpoint, api_key, urls, extract_depth=advanced", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(makeJsonResponse(extractFixture));

    const urls = [
      "https://arxiv.org/abs/2309.15217",
      "https://dl.acm.org/doi/10.1145/abc",
    ];
    const client = createTavilyClient(FAKE_API_KEY);
    await client.extract(urls);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(`${TAVILY_BASE}/extract`);
    expect((init as RequestInit).method).toBe("POST");

    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.api_key).toBe(FAKE_API_KEY);
    expect(body.urls).toEqual(urls);
    expect(body.extract_depth).toBe("advanced");
  });

  it("parses ok and failed results correctly from fixture", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      makeJsonResponse(extractFixture)
    );

    const client = createTavilyClient(FAKE_API_KEY);
    const docs = await client.extract([
      "https://arxiv.org/abs/2309.15217",
      "https://ieeexplore.ieee.org/document/10234567",
    ]);

    const successDocs = docs.filter((d) => d.ok);
    const failedDocs = docs.filter((d) => !d.ok);

    expect(successDocs.length).toBe(extractFixture.results.length);
    for (const doc of successDocs) {
      expect(doc.ok).toBe(true);
      expect(doc.text).toBeTruthy();
      expect(doc.error).toBeUndefined();
    }

    expect(failedDocs.length).toBe(extractFixture.failed_results.length);
    for (const doc of failedDocs) {
      expect(doc.ok).toBe(false);
      expect(doc.error).toBeTruthy();
      expect(doc.text).toBeUndefined();
    }
  });

  it("short-circuits and returns empty array without calling fetch when URL list is empty", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(makeJsonResponse(extractFixture));

    const client = createTavilyClient(FAKE_API_KEY);
    const docs = await client.extract([]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(docs).toHaveLength(0);
  });

  it("throws on HTTP 4xx or 5xx with status code in message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      makeJsonResponse({ error: "Bad Request" }, 400)
    );
    const client = createTavilyClient(FAKE_API_KEY);
    await expect(client.extract(["https://arxiv.org/abs/123"])).rejects.toThrow(/400/);
  });
});

// ---------------------------------------------------------------------------
// search/extract audit logging
// ---------------------------------------------------------------------------

describe("search/extract audit logging", () => {
  const tempFiles: string[] = [];

  function uniqueAuditPath(): string {
    const p = path.join(os.tmpdir(), `tavily-audit-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
    tempFiles.push(p);
    return p;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const f of tempFiles.splice(0)) {
      await fs.unlink(f).catch(() => undefined);
    }
  });

  it("appends a JSONL record to auditLogPath on successful search with required fields", async () => {
    const auditPath = uniqueAuditPath();
    const fakeFetch = vi.fn().mockResolvedValue(makeJsonResponse(searchFixture));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, auditPath);

    await client.search("q");

    const raw = await fs.readFile(auditPath, "utf-8");
    const lines = raw.trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record["function"]).toBe("search");
    expect(record["query"]).toBe("q");
    expect(typeof record["durationMs"]).toBe("number");
    expect(typeof record["resultCount"]).toBe("number");
    expect(Array.isArray(record["results"])).toBe(true);
    expect(record["error"]).toBeUndefined();
  });

  it("appends a JSONL record on search failure with error field set", async () => {
    const auditPath = uniqueAuditPath();
    const fakeFetch = vi.fn().mockResolvedValue(makeJsonResponse({ error: "Internal Server Error" }, 500));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, auditPath);

    await expect(client.search("q")).rejects.toThrow();

    const raw = await fs.readFile(auditPath, "utf-8");
    const lines = raw.trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record["function"]).toBe("search");
    expect(typeof record["error"]).toBe("string");
    expect((record["error"] as string).length).toBeGreaterThan(0);
    expect(record["results"]).toBeUndefined();
  });

  it("appends two JSONL lines when both search and extract are called sequentially", async () => {
    const auditPath = uniqueAuditPath();
    const fakeFetch = vi.fn()
      .mockResolvedValueOnce(makeJsonResponse(searchFixture))
      .mockResolvedValueOnce(makeJsonResponse(extractFixture));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, auditPath);

    await client.search("first");
    await client.extract(["https://arxiv.org/abs/2309.15217"]);

    const raw = await fs.readFile(auditPath, "utf-8");
    const lines = raw.trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(first["function"]).toBe("search");
    expect(second["function"]).toBe("extract");
  });

  it("swallow-and-warn when audit write fails: search still resolves and stderr warns", async () => {
    const badAuditPath = path.join(os.tmpdir(), `nonexistent-${Date.now()}`, "nested", "audit.jsonl");

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const fakeFetch = vi.fn().mockResolvedValue(makeJsonResponse(searchFixture));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, badAuditPath);

    const results = await client.search("q");
    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBeGreaterThan(0);

    expect(stderrSpy).toHaveBeenCalled();
    const warnMsg = stderrSpy.mock.calls.flat().join("");
    expect(warnMsg).toMatch(/Warning/i);
  });
});

// ---------------------------------------------------------------------------
// Sidecar .txt audit file — Task F (Tavily side)
// ---------------------------------------------------------------------------

describe("TavilyClient sidecar .txt audit file", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      const entries = await fs.readdir(dir).catch(() => [] as string[]);
      for (const entry of entries) {
        await fs.unlink(path.join(dir, entry)).catch(() => undefined);
      }
      await fs.rmdir(dir).catch(() => undefined);
    }
  });

  async function makeAuditDir(): Promise<{ jsonlPath: string; txtPath: string }> {
    const dir = path.join(
      os.tmpdir(),
      `tavily-sidecar-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await fs.mkdir(dir, { recursive: true });
    tempDirs.push(dir);
    return {
      jsonlPath: path.join(dir, "search-audit.jsonl"),
      txtPath: path.join(dir, "search-audit.txt"),
    };
  }

  it("writes sidecar .txt for search: file exists, contains function name and query", async () => {
    const { jsonlPath, txtPath } = await makeAuditDir();
    const fakeFetch = vi.fn().mockResolvedValue(makeJsonResponse(searchFixture));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, jsonlPath);

    await client.search("banner test query");

    const stat = await fs.stat(txtPath);
    expect(stat.isFile()).toBe(true);

    const txtContent = await fs.readFile(txtPath, "utf-8");
    expect(txtContent).toContain("search");
    expect(txtContent).toContain("banner test query");
  });

  it("sidecar .txt appends across search and extract calls: both function names present", async () => {
    const { jsonlPath, txtPath } = await makeAuditDir();
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(makeJsonResponse(searchFixture))
      .mockResolvedValueOnce(makeJsonResponse(extractFixture));
    const client = createTavilyClient(FAKE_API_KEY, fakeFetch, jsonlPath);

    await client.search("first multi call");
    await client.extract(["https://arxiv.org/abs/2309.15217"]);

    const txtContent = await fs.readFile(txtPath, "utf-8");
    expect(txtContent).toContain("search");
    expect(txtContent).toContain("extract");
    expect(txtContent).toContain("URLS REQUESTED:");
  });
});
