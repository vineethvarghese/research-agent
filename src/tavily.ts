/**
 * Tavily search-and-extract client factory.
 *
 * Wraps the Tavily REST API (search + extract endpoints) and implements the
 * TavilyClient interface. Every call is recorded to a dual-format audit log
 * (JSONL + human-readable .txt sidecar) when an audit path is supplied.
 *
 * Side effects:
 *  - Network: one HTTPS call to api.tavily.com per TavilyClient method.
 *  - File I/O: up to two appends per call (audit JSONL + sidecar .txt) when
 *    auditLogPath is provided. Append errors are swallowed with a stderr warning.
 *
 * The internal response-shape interfaces (TavilySearchResponse, etc.) are
 * file-private because they represent the raw Tavily API wire format; callers
 * work exclusively with the normalized SearchResult / ExtractedDoc types.
 */
import * as path from "node:path";
import type { SearchResult, SearchOptions, ExtractedDoc, TavilyClient, TavilyAuditRecord } from "./types.js";
import { TAVILY_BASE_URL, SEARCH_AUDIT_TEXT_FILENAME, AUDIT_WRAP_WIDTH } from "./config.js";
import { formatTavilyRecord } from "./auditFormat.js";
import { createDualAuditWriter } from "./auditWriter.js";

/** Wire-format shape of a single result from the Tavily /search endpoint. */
interface TavilySearchResponseResult {
  title: string;
  url: string;
  content: string;
  score?: number;
  published_date?: string;
}

/** Wire-format shape of the Tavily /search response body. */
interface TavilySearchResponse {
  query: string;
  results: TavilySearchResponseResult[];
}

/** Wire-format shape of a successfully extracted document from the Tavily /extract endpoint. */
interface TavilyExtractResponseResult {
  url: string;
  raw_content: string;
}

/** Wire-format shape of a failed extraction in a Tavily /extract response. */
interface TavilyExtractFailedResult {
  url: string;
  error: string;
}

/** Wire-format shape of the Tavily /extract response body. */
interface TavilyExtractResponse {
  results: TavilyExtractResponseResult[];
  failed_results: TavilyExtractFailedResult[];
}

/**
 * Throw a descriptive Error if the HTTP response status is not OK (2xx).
 * Includes up to 200 characters of the response body for diagnosis.
 *
 * @param response - The fetch Response to check.
 * @throws Error with status code and partial body on non-2xx responses.
 */
async function assertOk(response: Response): Promise<void> {
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Tavily API error ${response.status}: ${body.slice(0, 200)}`
    );
  }
}

/**
 * Construct a TavilyClient that communicates with the Tavily REST API.
 *
 * @param apiKey       - Tavily API key sent in the JSON request body.
 * @param fetchImpl    - Fetch implementation to use; defaults to globalThis.fetch.
 *   Inject a test double here to avoid live network calls in unit tests.
 * @param auditLogPath - Optional absolute path to the search audit .jsonl file.
 *   When provided, each call appends one JSONL line and one formatted block to
 *   the human-readable sidecar in the same directory. When omitted, no audit
 *   file is written (safe for tests that don't need auditing).
 * @returns A TavilyClient with `search` and `extract` methods.
 */
export function createTavilyClient(
  apiKey: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  auditLogPath?: string
): TavilyClient {
  // Build the dual-writer once if an audit path was supplied; otherwise use a no-op.
  const appendAuditRecord: (record: TavilyAuditRecord) => Promise<void> =
    auditLogPath !== undefined
      ? createDualAuditWriter<TavilyAuditRecord>(
          auditLogPath,
          path.join(path.dirname(auditLogPath), SEARCH_AUDIT_TEXT_FILENAME),
          formatTavilyRecord,
          AUDIT_WRAP_WIDTH
        )
      : () => Promise.resolve();

  /**
   * Search Tavily and return normalized results.
   *
   * Maps Tavily's `content` field to `snippet` and `published_date` to
   * `publishedDate` so callers never see the raw wire-format field names.
   * An audit record is written whether the call succeeds or throws.
   *
   * @param query - Web search query string.
   * @param opts  - Optional depth and max-results overrides.
   * @returns Normalized search results; empty array if Tavily returns none.
   * @throws Error (wrapping assertOk) on non-2xx HTTP responses or network failures.
   */
  async function search(
    query: string,
    opts?: SearchOptions
  ): Promise<SearchResult[]> {
    const start = Date.now();
    const timestamp = new Date().toISOString();

    const body: Record<string, unknown> = {
      api_key: apiKey,
      query,
      include_answer: false,
      include_raw_content: false,
    };

    if (opts?.depth !== undefined) {
      body["search_depth"] = opts.depth;
    }
    if (opts?.maxResults !== undefined) {
      body["max_results"] = opts.maxResults;
    }

    try {
      const response = await fetchImpl(`${TAVILY_BASE_URL}/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      await assertOk(response);

      const data = (await response.json()) as TavilySearchResponse;

      const results = (data.results ?? []).map((r) => {
        const result: SearchResult = {
          title: r.title,
          url: r.url,
          snippet: r.content,
        };
        if (r.score !== undefined) {
          result.score = r.score;
        }
        if (r.published_date !== undefined) {
          result.publishedDate = r.published_date;
        }
        return result;
      });

      const record: TavilyAuditRecord = {
        timestamp,
        function: "search",
        durationMs: Date.now() - start,
        resultCount: results.length,
        results: results.map((r) => ({ url: r.url, title: r.title })),
        query,
        ...(opts?.depth !== undefined && { searchDepth: opts.depth }),
        ...(opts?.maxResults !== undefined && { maxResults: opts.maxResults }),
      };
      await appendAuditRecord(record);

      return results;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const record: TavilyAuditRecord = {
        timestamp,
        function: "search",
        durationMs: Date.now() - start,
        query,
        ...(opts?.depth !== undefined && { searchDepth: opts.depth }),
        ...(opts?.maxResults !== undefined && { maxResults: opts.maxResults }),
        error: errorMsg,
      };
      await appendAuditRecord(record);
      throw err;
    }
  }

  /**
   * Extract full page text from a list of URLs via Tavily's /extract endpoint.
   *
   * Both successful and failed results from the Tavily response are included in
   * the returned array; callers distinguish them via the `ok` field. This
   * preserves a complete picture of what was requested even when some URLs fail.
   *
   * Returns immediately with an empty array when `urls` is empty, avoiding an
   * unnecessary API call.
   *
   * @param urls - Absolute URLs to extract content from.
   * @returns One ExtractedDoc per URL; ok === false on extraction failure.
   * @throws Error on non-2xx HTTP responses or network failures.
   */
  async function extract(urls: string[]): Promise<ExtractedDoc[]> {
    if (urls.length === 0) {
      return [];
    }

    const start = Date.now();
    const timestamp = new Date().toISOString();

    try {
      const response = await fetchImpl(`${TAVILY_BASE_URL}/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          urls,
          extract_depth: "advanced",
        }),
      });

      await assertOk(response);

      const data = (await response.json()) as TavilyExtractResponse;

      const docs: ExtractedDoc[] = [];

      for (const r of data.results ?? []) {
        docs.push({ url: r.url, ok: true, text: r.raw_content });
      }

      for (const r of data.failed_results ?? []) {
        docs.push({ url: r.url, ok: false, error: r.error });
      }

      const okCount = docs.filter((d) => d.ok).length;
      const failCount = docs.filter((d) => !d.ok).length;

      const record: TavilyAuditRecord = {
        timestamp,
        function: "extract",
        durationMs: Date.now() - start,
        urlsRequested: urls,
        extractedOk: okCount,
        extractedFailed: failCount,
      };
      await appendAuditRecord(record);

      return docs;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const record: TavilyAuditRecord = {
        timestamp,
        function: "extract",
        durationMs: Date.now() - start,
        urlsRequested: urls,
        error: errorMsg,
      };
      await appendAuditRecord(record);
      throw err;
    }
  }

  return { search, extract };
}
