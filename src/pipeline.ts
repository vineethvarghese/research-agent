/**
 * Core research pipeline orchestrator.
 *
 * Coordinates the full lifecycle of a single research run for one topic:
 *  1. Craft an initial search query via the LLM.
 *  2. Search Tavily and apply the reputability filter (blocklist + LLM classify).
 *  3. Score the filtered results by distinct-domain count; retry with a refined
 *     query up to config.maxRetries times if the score is below config.minPoints.
 *  4. Optionally prompt the user to proceed when results remain weak.
 *  5. Extract full page text from the surviving URLs.
 *  6. Write a Markdown article and persist output files.
 *
 * Side effects:
 *  - Network: calls tavily.search(), tavily.extract(), and llm.* methods.
 *  - File I/O: creates the per-topic output directory and writes article.md,
 *    sources.json, and a timestamped run-<ts>.log.
 *  - Audit: calls makeReputabilityWriter() which appends records to the search
 *    audit JSONL and its .txt sidecar.
 *  - stdout: the article Markdown is streamed to process.stdout via io.stdout().
 *
 * Exported: PipelineDeps (interface), run() (function).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  TavilyClient,
  LlmClient,
  AgentConfig,
  Article,
  ScoredResults,
  SourceRecord,
  ExtractedDoc,
  SearchResult,
  ReputabilityAuditRecord,
} from "./types.js";
import { score } from "./scoring.js";
import { SEARCH_AUDIT_TEXT_FILENAME, AUDIT_WRAP_WIDTH } from "./config.js";
import { slugify } from "./slug.js";
import { isBlocklistedDomain } from "./reputability.js";
import { formatReputabilityRecord } from "./auditFormat.js";
import { createDualAuditWriter } from "./auditWriter.js";

/**
 * Dependency injection bag for the pipeline run() function.
 *
 * Supports two usage patterns:
 *  - Production (index.ts): supply `llmFactory` and `tavilyFactory` so that
 *    each run creates clients with per-topic audit log paths.
 *  - Tests: supply pre-built `llm` and `tavily` clients directly to avoid
 *    live network calls and audit file writes.
 *
 * The `io` field defaults to real fs.writeFile + process.stdout; inject a
 * test double to capture output without touching the filesystem.
 */
export interface PipelineDeps {
  /** Pre-built client (used by tests). Mutually exclusive with tavilyFactory. */
  tavily?: TavilyClient;
  /** Pre-built client (used by tests). Mutually exclusive with llmFactory. */
  llm?: LlmClient;
  /** Factory called after the topic slug is known (used by index.ts). */
  llmFactory?: (topic: string) => LlmClient;
  /**
   * Optional factory for the Tavily client, called after the topic slug is known.
   * When provided, takes precedence over `tavily` for the actual search/extract calls.
   * Omit in tests that inject `tavily` directly — the factory is purely additive.
   */
  tavilyFactory?: (topic: string) => TavilyClient;
  config: AgentConfig;
  /** Called when score is below threshold; returns true to proceed with weak results. */
  askProceedAnyway: () => Promise<boolean>;
  io?: {
    writeFile: (path: string, data: string) => Promise<void>;
    stdout: (msg: string) => void;
  };
  /** Path to the search audit JSONL; used to co-locate the reputability record. */
  searchAuditLogPath?: string;
}

/**
 * Produce a compact timestamp suffix for use in run log filenames.
 * Format: YYYYMMDDTHHmmss (ISO 8601 with separators stripped).
 */
function runTimestampSuffix(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+/, "");
}

/**
 * Resolve concrete TavilyClient and LlmClient from the injected deps.
 *
 * Resolution order:
 *  - LLM:   deps.llm (direct) ?? deps.llmFactory(topic) ?? throw
 *  - Tavily: deps.tavilyFactory(topic) ?? deps.tavily (direct) ?? throw
 *
 * The factory always wins over the direct client for Tavily so that
 * production code (which needs per-topic audit paths) is not accidentally
 * bypassed when both are supplied.
 *
 * @param deps  - PipelineDeps from the run() caller.
 * @param topic - The research topic, passed to factories for slug computation.
 * @returns Resolved { tavily, llm } pair.
 * @throws Error if neither a client nor a factory is supplied for either service.
 */
function resolveClients(
  deps: PipelineDeps,
  topic: string
): { tavily: TavilyClient; llm: LlmClient } {
  const llm =
    deps.llm ??
    (deps.llmFactory
      ? deps.llmFactory(topic)
      : (() => {
          throw new Error("PipelineDeps must supply llm or llmFactory");
        })());

  const tavily =
    deps.tavilyFactory
      ? deps.tavilyFactory(topic)
      : deps.tavily ??
        (() => {
          throw new Error("PipelineDeps must supply tavily or tavilyFactory");
        })();

  return { tavily, llm };
}

/**
 * Build the sources.json array from scored results and successfully extracted docs.
 *
 * Only URLs that were both scored (parseable domain) and successfully extracted
 * appear in the output — there is no point citing a page whose content the LLM
 * never saw. Title falls back to the URL string when Tavily did not return one.
 *
 * @param scored  - Scored results grouping URLs by registrable domain.
 * @param okDocs  - Extracted documents with ok === true.
 * @returns One SourceRecord per successfully extracted URL, in site-hit order.
 */
function buildSourceRecords(
  scored: ScoredResults,
  okDocs: ExtractedDoc[]
): SourceRecord[] {
  const okUrlSet = new Set(okDocs.map((d) => d.url));
  const titleByUrl = new Map(scored.allResults.map((r) => [r.url, r.title]));
  const records: SourceRecord[] = [];

  for (const hit of scored.hitsBySite) {
    for (const url of hit.urls) {
      if (okUrlSet.has(url)) {
        records.push({
          url,
          title: titleByUrl.get(url) ?? url,
          site: hit.site,
          points: 1,
        });
      }
    }
  }

  return records;
}

/**
 * Build the plain-text run log written to run-<timestamp>.log.
 *
 * Records the run timestamp, query chain, final diversity score, and the
 * matched site list — useful for post-run analysis without opening the JSON.
 *
 * @param previousQueries - All queries tried, in order.
 * @param scored          - Final scored results after the last search attempt.
 * @returns Newline-terminated multi-line string.
 */
function buildRunLog(previousQueries: string[], scored: ScoredResults): string {
  const lines: string[] = [
    `Run at: ${new Date().toISOString()}`,
    `Queries tried: ${previousQueries.join(" -> ")}`,
    `Final score: ${scored.points} points`,
    `Matched sites: ${scored.hitsBySite.map((h) => h.site).join(", ")}`,
  ];
  return lines.join("\n") + "\n";
}

/**
 * Build a ReputabilityAuditRecord writer that appends to the search audit log.
 *
 * Reputability records are co-located in the search audit file (not the LLM
 * audit file) because they describe the quality of search results, not an LLM
 * call. Returns a no-op function when searchAuditLogPath is undefined so
 * callers don't need to guard against the missing-path case.
 *
 * @param searchAuditLogPath - Path to the search audit JSONL, or undefined.
 * @returns Async function that appends a ReputabilityAuditRecord (or no-op).
 */
function makeReputabilityWriter(
  searchAuditLogPath: string | undefined
): (record: ReputabilityAuditRecord) => Promise<void> {
  if (searchAuditLogPath === undefined) {
    return () => Promise.resolve();
  }
  return createDualAuditWriter<ReputabilityAuditRecord>(
    searchAuditLogPath,
    path.join(path.dirname(searchAuditLogPath), SEARCH_AUDIT_TEXT_FILENAME),
    formatReputabilityRecord,
    AUDIT_WRAP_WIDTH
  );
}

/**
 * Apply the "Option C" hybrid reputability filter to a set of raw search results.
 *
 * Two-stage approach:
 *  1. Static blocklist (fast, free): drop URLs whose registrable domain appears
 *     in BLOG_DOMAIN_BLOCKLIST. These are structurally low-quality sources.
 *  2. LLM classification (slower, costs tokens): send the remaining candidates
 *     to classifySources(); keep only those labelled "reputable".
 *
 * The classifier is advisory, not load-bearing. When it fails (network error,
 * parse failure, etc.) the function falls back to returning all non-blocklisted
 * candidates — identical behavior to the pre-classifier baseline — rather than
 * crashing the run. The fallback is recorded in the audit log via the `error`
 * field.
 *
 * @param topic              - Research topic forwarded to classifySourcesPrompt.
 * @param results            - Raw search results from the current Tavily call.
 * @param llm                - LLM client used for classification.
 * @param searchAuditLogPath - Path for the reputability audit record (may be undefined).
 * @returns Filtered subset of `results` containing only reputable sources.
 */
async function applyReputabilityFilter(
  topic: string,
  results: SearchResult[],
  llm: LlmClient,
  searchAuditLogPath: string | undefined
): Promise<SearchResult[]> {
  const appendAuditRecord = makeReputabilityWriter(searchAuditLogPath);
  const start = Date.now();
  const recordTimestamp = new Date().toISOString();

  const blocklisted: string[] = [];
  const candidateResults: SearchResult[] = [];

  for (const r of results) {
    if (isBlocklistedDomain(r.url)) {
      blocklisted.push(r.url);
    } else {
      candidateResults.push(r);
    }
  }

  // Short-circuit: if every result was blocklisted, skip the LLM call entirely.
  if (candidateResults.length === 0) {
    const record: ReputabilityAuditRecord = {
      timestamp: recordTimestamp,
      function: "reputabilityFilter",
      durationMs: Date.now() - start,
      totalCandidates: results.length,
      blocklisted,
      classified: [],
      kept: [],
    };
    await appendAuditRecord(record);
    return [];
  }

  const classifyInput = {
    topic,
    candidates: candidateResults.map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.snippet,
    })),
  };

  // The classifier is advisory, not load-bearing. When it fails we fall back to
  // the blocklist-filtered set — identical to the pre-reputability behavior —
  // rather than crashing the entire research run.
  let kept: SearchResult[];
  let classifyError: string | undefined;

  try {
    const { verdicts } = await llm.classifySources(classifyInput);

    const keptUrlSet = new Set(
      verdicts.filter((v) => v.verdict === "reputable").map((v) => v.url)
    );
    kept = candidateResults.filter((r) => keptUrlSet.has(r.url));

    const record: ReputabilityAuditRecord = {
      timestamp: recordTimestamp,
      function: "reputabilityFilter",
      durationMs: Date.now() - start,
      totalCandidates: results.length,
      blocklisted,
      classified: verdicts.map((v) => ({
        url: v.url,
        verdict: v.verdict,
        reason: v.reason,
      })),
      kept: kept.map((r) => r.url),
    };

    await appendAuditRecord(record);
  } catch (err) {
    classifyError = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `Warning: reputability classifier failed; using unfiltered results. ${classifyError}\n`
    );

    // Treat every candidate as reputable — same as the pre-classifier baseline.
    kept = candidateResults;

    const record: ReputabilityAuditRecord = {
      timestamp: recordTimestamp,
      function: "reputabilityFilter",
      durationMs: Date.now() - start,
      totalCandidates: results.length,
      blocklisted,
      classified: [],
      kept: candidateResults.map((r) => r.url),
      error: classifyError,
    };

    await appendAuditRecord(record);
  }

  return kept;
}

/**
 * Run the search + reputability-filter + scoring retry loop.
 *
 * On each attempt:
 *  1. Search Tavily with the current query.
 *  2. Apply the reputability filter to the raw results.
 *  3. Score the filtered results.
 *  4. Break early if points >= config.minPoints.
 *  5. On all but the last attempt, ask the LLM to refine the query and loop.
 *
 * The loop runs at most config.maxRetries + 1 times (one initial attempt plus
 * up to maxRetries refinements).
 *
 * @param tavily           - Tavily client for search calls.
 * @param llm              - LLM client for query refinement.
 * @param topic            - Original user topic (for refineQuery context).
 * @param initialQuery     - First query to try (from craftInitialQuery).
 * @param config           - Pipeline configuration.
 * @param searchAuditLogPath - Path for reputability audit records (may be undefined).
 * @returns Final scored results and the ordered list of all queries tried.
 */
async function searchWithRetry(
  tavily: TavilyClient,
  llm: LlmClient,
  topic: string,
  initialQuery: string,
  config: AgentConfig,
  searchAuditLogPath?: string
): Promise<{ finalScored: ScoredResults; previousQueries: string[] }> {
  const previousQueries: string[] = [];
  let scored: ScoredResults | null = null;
  let currentQuery = initialQuery;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    previousQueries.push(currentQuery);

    const rawResults = await tavily.search(currentQuery, {
      depth: config.tavilySearchDepth,
      maxResults: config.tavilyMaxResults,
    });

    // Apply the reputability filter before scoring.
    const filteredResults = await applyReputabilityFilter(
      topic,
      rawResults,
      llm,
      searchAuditLogPath
    );

    scored = score(filteredResults);

    if (scored.points >= config.minPoints) {
      break;
    }

    if (attempt === config.maxRetries) {
      break;
    }

    currentQuery = await llm.refineQuery({
      originalTopic: topic,
      previousQueries: [...previousQueries],
      lastScore: scored.points,
      lastHits: scored.hitsBySite,
    });
  }

  return { finalScored: scored!, previousQueries };
}

/**
 * Write the three pipeline output artifacts to disk.
 *
 * Files created:
 *  - article.md            — The Markdown article text.
 *  - sources.json          — JSON array of SourceRecord objects.
 *  - run-<timestamp>.log   — Plain-text summary of queries, score, and sites.
 *
 * @param io              - Injected I/O abstraction (real or test double).
 * @param outDir          - Absolute path to the per-topic output directory.
 * @param markdown        - Article Markdown string.
 * @param sources         - Source records to serialize to JSON.
 * @param previousQueries - All queries tried in the run.
 * @param finalScored     - Final scored results for the run log.
 * @param timestampSuffix - Timestamp string for the log filename.
 * @returns Absolute path to the written article.md file.
 */
async function persistArtifacts(
  io: { writeFile: (path: string, data: string) => Promise<void> },
  outDir: string,
  markdown: string,
  sources: SourceRecord[],
  previousQueries: string[],
  finalScored: ScoredResults,
  timestampSuffix: string
): Promise<string> {
  const articlePath = path.join(outDir, "article.md");
  const sourcesPath = path.join(outDir, "sources.json");
  const logPath = path.join(outDir, `run-${timestampSuffix}.log`);

  await io.writeFile(articlePath, markdown);
  await io.writeFile(sourcesPath, JSON.stringify(sources, null, 2));
  await io.writeFile(logPath, buildRunLog(previousQueries, finalScored));

  return articlePath;
}

/**
 * Execute a complete research run for a single topic.
 *
 * This is the top-level entry point called by index.ts for each user-supplied
 * topic. It orchestrates every step of the pipeline in order and returns a
 * fully populated Article on success, or null if the user declined to proceed
 * with weak results.
 *
 * The caller is responsible for:
 *  - Creating a `Prompter` and passing `askProceedAnyway`.
 *  - Supplying either pre-built clients (tests) or factory functions (production).
 *  - Handling errors thrown by this function (index.ts catches and prints them).
 *
 * @param deps  - Dependency injection bag (clients, config, I/O, audit path).
 * @param topic - User-supplied free-text research topic.
 * @returns The completed Article, or null if the user aborted a weak run.
 * @throws Error if all extractions fail or if a required client/factory is missing.
 */
export async function run(deps: PipelineDeps, topic: string): Promise<Article | null> {
  const { config } = deps;

  const io = deps.io ?? {
    writeFile: async (p: string, data: string) => {
      await fs.writeFile(p, data, "utf-8");
    },
    stdout: (msg: string) => {
      process.stdout.write(msg + "\n");
    },
  };

  const slug = slugify(topic);
  const outDir = path.join(config.outputDir, slug);
  await fs.mkdir(outDir, { recursive: true });

  const { tavily, llm } = resolveClients(deps, topic);

  const initialQuery = await llm.craftInitialQuery(topic);

  const { finalScored, previousQueries } = await searchWithRetry(
    tavily,
    llm,
    topic,
    initialQuery,
    config,
    deps.searchAuditLogPath
  );

  if (finalScored.points < config.minPoints) {
    const proceed = await deps.askProceedAnyway();
    if (!proceed) {
      return null;
    }
  }

  const extracted = await tavily.extract(finalScored.matchedUrls);
  const okDocs = extracted.filter((d) => d.ok);

  if (okDocs.length === 0) {
    throw new Error("All extractions failed; no extractable sources.");
  }

  const markdown = await llm.writeArticle({
    topic,
    targetWords: config.articleTargetWords,
    docs: okDocs,
  });

  const sources = buildSourceRecords(finalScored, okDocs);
  const articlePath = await persistArtifacts(
    io,
    outDir,
    markdown,
    sources,
    previousQueries,
    finalScored,
    runTimestampSuffix()
  );

  io.stdout(markdown);

  return {
    topic,
    markdown,
    sources,
    outputDir: outDir,
    articlePath,
    weak: finalScored.points < config.minPoints,
  };
}
