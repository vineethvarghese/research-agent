/**
 * Central configuration constants and environment-variable loading.
 *
 * All tuneable knobs live here as named exports so that tests and callers can
 * import individual values without importing the full config object. The one
 * function, loadConfig(), reads env vars and throws early with a human-readable
 * message if required keys are absent.
 *
 * Side effects: none at import time. loadConfig() reads process.env.
 */
import type { AgentConfig } from "./types.js";

/**
 * Minimum number of distinct reputable-source domains required before the
 * pipeline accepts a search result set without re-querying. Raising this
 * forces more diverse sourcing but may increase LLM retry costs.
 */
export const MIN_POINTS = 3;

/**
 * Maximum number of query-refinement retries the pipeline will attempt
 * before prompting the user to proceed with weak results.
 */
export const MAX_RETRIES = 3;

/** Target article length in words, passed to the article-writing prompt. */
export const ARTICLE_TARGET_WORDS = 1000;

/**
 * Tavily search depth used for all production searches.
 * "advanced" returns richer results at higher API cost versus "basic".
 */
export const TAVILY_SEARCH_DEPTH = "advanced" as const;

/** Maximum results to request per Tavily search call. */
export const TAVILY_MAX_RESULTS = 10;

/** Default Anthropic model identifier used for all LLM calls. */
export const ANTHROPIC_MODEL = "claude-sonnet-4-6";

/** Root directory under which per-topic output folders are created. */
export const OUTPUT_DIR = "output";

/** Filename for the per-topic LLM audit JSONL file (machine-readable). */
export const AUDIT_LOG_FILENAME = "llm-audit.jsonl";

/** Filename for the per-topic Tavily search audit JSONL file (machine-readable). */
export const SEARCH_AUDIT_LOG_FILENAME = "search-audit.jsonl";

/**
 * Maximum number of characters kept from each extracted document when
 * assembling the article-writing prompt. Truncating here prevents the prompt
 * from exceeding the model's context window when many large pages are fetched.
 */
export const EXTRACT_TEXT_TRUNCATE_CHARS = 8_000;

/** Base URL for all Tavily API requests. */
export const TAVILY_BASE_URL = "https://api.tavily.com";

/** Base URL for all Anthropic API requests. */
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

/** Per-request network timeout in milliseconds for external API calls. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Static blocklist of registrable domains that are unconditionally excluded
 * from search results before LLM classification.
 *
 * These domains represent personal blogs, community forums, Q&A sites, and
 * social platforms that are structurally unlikely to contain primary research.
 * Blocking them here saves LLM classifier budget for borderline cases.
 *
 * Note: linkedin.com covers linkedin.com/pulse (personal long-form articles).
 * stackoverflow.com is excluded because it contains opinion/Q&A, not primary research.
 */
export const BLOG_DOMAIN_BLOCKLIST = [
  "medium.com",
  "substack.com",
  "wordpress.com",
  "blogspot.com",
  "ghost.io",
  "dev.to",
  "hashnode.com",
  "hashnode.dev",
  "notion.site",
  "tumblr.com",
  "wix.com",
  "squarespace.com",
  "linkedin.com",      // covers linkedin.com/pulse (personal long-form)
  "quora.com",
  "reddit.com",
  "stackoverflow.com", // opinion/Q&A, not primary research
] as const;

/** Filename for the human-readable LLM audit sidecar (.txt). */
export const LLM_AUDIT_TEXT_FILENAME = "llm-audit.txt";

/** Filename for the human-readable search audit sidecar (.txt). */
export const SEARCH_AUDIT_TEXT_FILENAME = "search-audit.txt";

/**
 * Soft column width used when word-wrapping audit text output.
 * Adjust to match your terminal width or log-viewer preferences.
 */
export const AUDIT_WRAP_WIDTH = 100;

/**
 * Read required API keys from environment variables and construct an AgentConfig.
 *
 * Throws a descriptive Error (exit code 2 in index.ts) if either key is absent,
 * so the user gets an actionable message before any network calls are made.
 *
 * @returns Fully populated AgentConfig with all defaults applied.
 * @throws Error if TAVILY_API_KEY or ANTHROPIC_API_KEY are not set.
 */
export function loadConfig(): AgentConfig {
  const tavilyApiKey = process.env["TAVILY_API_KEY"];
  const anthropicApiKey = process.env["ANTHROPIC_API_KEY"];

  if (!tavilyApiKey) {
    throw new Error(
      "Missing env var: TAVILY_API_KEY. Export it and retry."
    );
  }
  if (!anthropicApiKey) {
    throw new Error(
      "Missing env var: ANTHROPIC_API_KEY. Export it and retry."
    );
  }

  return {
    tavilyApiKey,
    anthropicApiKey,
    model: ANTHROPIC_MODEL,
    minPoints: MIN_POINTS,
    maxRetries: MAX_RETRIES,
    articleTargetWords: ARTICLE_TARGET_WORDS,
    tavilySearchDepth: TAVILY_SEARCH_DEPTH,
    tavilyMaxResults: TAVILY_MAX_RESULTS,
    outputDir: OUTPUT_DIR,
  };
}
