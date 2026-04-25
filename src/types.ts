/**
 * Shared domain types for the research-agent pipeline.
 *
 * This file is intentionally free of runtime logic — it only declares the
 * interfaces and types that flow between modules. Import from here rather
 * than from individual modules to avoid circular dependencies.
 *
 * Key relationships:
 *  - AgentConfig       is constructed by config.ts and threaded through pipeline.ts.
 *  - TavilyClient / LlmClient are the two external-service abstractions; their
 *    concrete implementations live in tavily.ts and llm.ts respectively.
 *  - The three Audit record types (LlmAuditRecord, TavilyAuditRecord,
 *    ReputabilityAuditRecord) are written to JSONL files by auditWriter.ts.
 */

/** Runtime configuration for the agent, assembled from environment variables and defaults. */
export interface AgentConfig {
  /** Tavily API key, read from TAVILY_API_KEY. */
  tavilyApiKey: string;
  /** Anthropic API key, read from ANTHROPIC_API_KEY. */
  anthropicApiKey: string;
  /** Anthropic model ID (e.g. "claude-sonnet-4-6"). */
  model: string;
  /**
   * Minimum number of distinct reputable-source domains required before the
   * pipeline accepts search results without prompting the user.
   */
  minPoints: number;
  /** Maximum number of query-refinement attempts before the pipeline gives up. */
  maxRetries: number;
  /** Target word count passed to the article-writing prompt. */
  articleTargetWords: number;
  /** Tavily search depth: "basic" for fast/cheap, "advanced" for richer results. */
  tavilySearchDepth: "basic" | "advanced";
  /** Maximum number of results to request per Tavily search call. */
  tavilyMaxResults: number;
  /** Root directory under which per-topic output folders are created. */
  outputDir: string;
}

/** Options forwarded to the Tavily search endpoint. */
export interface SearchOptions {
  /** Override the global search depth for this individual call. */
  depth?: "basic" | "advanced";
  /** Override the global max-results cap for this individual call. */
  maxResults?: number;
}

/** A single result returned by the Tavily search endpoint. */
export interface SearchResult {
  title: string;
  url: string;
  /** Short excerpt / abstract from the page, as returned by Tavily. */
  snippet: string;
  /** Tavily relevance score (0–1); absent on some results. */
  score?: number;
  /** ISO 8601 publication date when Tavily can infer it; otherwise absent. */
  publishedDate?: string;
}

/** All URLs from a single registrable domain that appeared in a result set. */
export interface SiteHit {
  /** Registrable domain, e.g. "arxiv.org". */
  site: string;
  urls: string[];
}

/**
 * Output of the scoring pass: grouped domain hits and a diversity point count.
 *
 * `points` equals `hitsBySite.length` — one point per distinct registrable
 * domain. The pipeline uses this to decide whether to retry with a refined
 * query or proceed to extraction.
 */
export interface ScoredResults {
  /** Original unfiltered result array passed in to score(). */
  allResults: SearchResult[];
  /** Results grouped by registrable domain, one entry per domain. */
  hitsBySite: SiteHit[];
  /** Number of distinct registrable domains (== hitsBySite.length). */
  points: number;
  /** Flat list of all URLs that could be parsed; passed to tavily.extract(). */
  matchedUrls: string[];
}

/** Full or partial content fetched from a single URL via Tavily extract. */
export interface ExtractedDoc {
  url: string;
  /** True when Tavily successfully retrieved page content. */
  ok: boolean;
  /** Raw page text; present only when ok === true. */
  text?: string;
  /** Tavily error message; present only when ok === false. */
  error?: string;
}

/** Input to LlmClient.refineQuery: context about why the previous query fell short. */
export interface RefineInput {
  /** The user's original free-text research topic. */
  originalTopic: string;
  /** All queries tried so far in the current retry loop, in order. */
  previousQueries: string[];
  /** Number of reputable-source domains the last query yielded. */
  lastScore: number;
  /** Per-site hit breakdown from the last scored result set. */
  lastHits: SiteHit[];
}

/** Input to LlmClient.writeArticle. */
export interface ArticleInput {
  topic: string;
  /** Approximate target length in words, forwarded into the writing prompt. */
  targetWords: number;
  /** Source pages to draw from; only successfully extracted docs are passed in. */
  docs: ExtractedDoc[];
}

/** The final output produced by a successful pipeline run. */
export interface Article {
  topic: string;
  /** GitHub-flavored Markdown body, written to article.md. */
  markdown: string;
  sources: SourceRecord[];
  /** Absolute path to the per-topic output directory. */
  outputDir: string;
  /** Absolute path to the article.md file inside outputDir. */
  articlePath: string;
  /**
   * True when the pipeline proceeded despite scoring below minPoints —
   * either because the user approved a weak run or after all retries.
   */
  weak: boolean;
}

/**
 * Metadata for one source URL that was successfully extracted and fed to the
 * article writer. Written to sources.json in the output directory.
 */
export interface SourceRecord {
  url: string;
  title: string;
  /** Registrable domain of the URL (e.g. "nature.com"). */
  site: string;
  /**
   * Always 1 in the current implementation; reserved for future per-source
   * relevance weighting.
   */
  points: number;
}

/** Input to LlmClient.classifySources. */
export interface ClassifyInput {
  /** The user's research topic, for context in the classification prompt. */
  topic: string;
  /** URL/title/snippet triples for all non-blocklisted search results. */
  candidates: Array<{ url: string; title: string; snippet: string }>;
}

/** The LLM's reputability verdict for a single candidate URL. */
export interface SourceVerdict {
  url: string;
  /**
   * Classification assigned by the LLM:
   *  - "reputable" — peer-reviewed paper, university/gov research, standards body.
   *  - "blog"      — personal blog, op-ed, hobby site.
   *  - "news"      — general-interest news outlet (credible but not primary research).
   *  - "other"     — forum, social, commercial, or unclassifiable.
   */
  verdict: "reputable" | "blog" | "news" | "other";
  /** Short natural-language explanation from the classifier. */
  reason: string;
}

/** Parsed response from LlmClient.classifySources. */
export interface ClassifyResult {
  verdicts: SourceVerdict[];
}

/**
 * Audit record written by pipeline.ts after each reputability filter pass.
 * Appended to the search audit JSONL so that blocklist decisions and LLM
 * classifier verdicts are co-located with the raw Tavily records.
 */
export interface ReputabilityAuditRecord {
  /** ISO 8601 timestamp at the start of the filter call. */
  timestamp: string;
  /** Discriminator; always "reputabilityFilter". */
  function: "reputabilityFilter";
  durationMs: number;
  /** Total number of search results before any filtering. */
  totalCandidates: number;
  /** URLs dropped by the static domain blocklist before LLM classification. */
  blocklisted: string[];
  /** LLM verdict for each URL that was not blocklisted. */
  classified: Array<{ url: string; verdict: "reputable" | "blog" | "news" | "other"; reason: string }>;
  /** URLs that survived all filtering and were passed to scoring. */
  kept: string[];
  /** Classifier error message, if the LLM call failed (kept falls back to all candidates). */
  error?: string;
}

/**
 * Audit record written by llm.ts after each Anthropic API call.
 * Captures prompts, response text, token usage, and latency for debugging
 * and cost analysis.
 */
export interface LlmAuditRecord {
  /** ISO 8601 timestamp at the start of the API call. */
  timestamp: string;
  /** Which LlmClient method produced this record. */
  function: "craftInitialQuery" | "refineQuery" | "writeArticle" | "classifySources";
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** Full response text; empty string when the call errored. */
  response: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  /** Error message if the Anthropic call threw; response/token counts will be 0. */
  error?: string;
}

/**
 * Audit record written by tavily.ts after each Tavily API call.
 * Fields vary depending on whether the call was a search or an extract.
 */
export interface TavilyAuditRecord {
  /** ISO 8601 timestamp at the start of the API call. */
  timestamp: string;
  /** Which TavilyClient method produced this record. */
  function: 'search' | 'extract';
  durationMs: number;
  /** Number of results returned; present on success. */
  resultCount?: number;
  /** Top-level hits: url + title only, no content dump. */
  results?: Array<{ url: string; title?: string }>;
  /** Search query string; present for "search" records. */
  query?: string;
  /** Tavily search depth used; present for "search" records. */
  searchDepth?: string;
  /** Max results requested; present for "search" records. */
  maxResults?: number;
  /** URLs passed to the extract call; present for "extract" records. */
  urlsRequested?: string[];
  /** Number of URLs extracted successfully; present for "extract" records. */
  extractedOk?: number;
  /** Number of URLs that failed extraction; present for "extract" records. */
  extractedFailed?: number;
  /** Error message when the API call threw; absent on success. */
  error?: string;
}

/** Interface for the Tavily search-and-extract client. */
export interface TavilyClient {
  /**
   * Search Tavily and return normalized results.
   * @param query - Web search query string.
   * @param opts  - Optional depth and result-count overrides.
   * @returns Normalized search results, empty array if none returned.
   */
  search(query: string, opts?: SearchOptions): Promise<SearchResult[]>;
  /**
   * Extract full page text from a list of URLs via Tavily.
   * @param urls - URLs to extract; returns immediately if the list is empty.
   * @returns One ExtractedDoc per URL; failed extractions have ok === false.
   */
  extract(urls: string[]): Promise<ExtractedDoc[]>;
}

/** Interface for the Anthropic LLM client. */
export interface LlmClient {
  /**
   * Produce an optimal web-search query for the given research topic.
   * Falls back to the raw topic string if the API call fails.
   * @param topic - User-supplied free-text research topic.
   * @returns A concise search query (no more than ~15 words).
   */
  craftInitialQuery(topic: string): Promise<string>;
  /**
   * Produce a refined search query given feedback about why previous queries
   * did not meet the source-diversity threshold.
   * @param input - Prior queries, score, and site-hit context.
   * @returns A new search query string.
   */
  refineQuery(input: RefineInput): Promise<string>;
  /**
   * Write a source-grounded research article in GitHub-flavored Markdown.
   * @param input - Topic, target word count, and extracted source documents.
   * @returns Markdown string including title, body, and a ## Sources section.
   */
  writeArticle(input: ArticleInput): Promise<string>;
  /**
   * Classify candidate URLs by source reputability.
   * @param input - Topic and candidate URL/title/snippet triples.
   * @returns Verdict for each candidate; falls back to "other" on parse failure.
   */
  classifySources(input: ClassifyInput): Promise<ClassifyResult>;
}
