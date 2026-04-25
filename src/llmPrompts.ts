/**
 * Pure prompt-building functions for each LLM operation.
 *
 * All prompt text is concentrated here so that prompt engineering is reviewable
 * and testable in isolation from SDK wiring. Each function takes typed inputs
 * and returns a `{ system, user }` pair that is forwarded verbatim to the
 * Anthropic messages API.
 *
 * No network calls, file I/O, or side effects occur in this module.
 *
 * Consumers: llm.ts calls these functions immediately before each
 * anthropic.messages.create() call.
 */
import type { RefineInput, ArticleInput, ClassifyInput } from "./types.js";
import { EXTRACT_TEXT_TRUNCATE_CHARS } from "./config.js";

/**
 * Build the system and user prompts for crafting an initial search query.
 *
 * The system prompt instructs the model to act as a research librarian and
 * produce a single concise query (≤15 words) optimized for Tavily rather than
 * Google advanced syntax. The user prompt provides the raw topic.
 *
 * @param topic - The user's free-text research topic.
 * @returns System and user prompt strings for the craftInitialQuery LLM call.
 */
export function craftInitialQueryPrompt(topic: string): { system: string; user: string } {
  return {
    system: `You are an expert research librarian and scientist with deep experience helping academics locate high-quality peer-reviewed papers. Given a broad research topic from a non-expert user, write ONE concise web-search query (no more than 15 words) that is most likely to surface canonical, high-signal results from diverse reputable sources.

Guidelines:
- Prefer canonical / technical terminology over colloquial phrasing.
- Include specific methods, model names, or key author surnames when they are strongly associated with the topic.
- Avoid quotes, boolean operators, site: filters, or date ranges — this query is consumed by Tavily, not Google advanced syntax.
- Output ONLY the query text. No preamble, no quotes, no explanation.`,
    user: `Research topic: ${topic}`,
  };
}

/**
 * Build the system and user prompts for refining a search query.
 *
 * The user prompt includes a summary of every previous query and the number
 * of reputable-source domains each returned, giving the model the context it
 * needs to pivot to less-tried angles.
 *
 * @param input - Prior queries, last diversity score, and per-site hit breakdown.
 * @returns System and user prompt strings for the refineQuery LLM call.
 */
export function refineQueryPrompt(input: RefineInput): { system: string; user: string } {
  const hitSummary =
    input.lastHits.length > 0
      ? input.lastHits
          .map((h) => `${h.site} (${h.urls.length} URL${h.urls.length === 1 ? "" : "s"})`)
          .join(", ")
      : "none";

  return {
    system: `You are a research-query refinement assistant. Given the original topic, the list of previously tried queries, and the fact that they returned too few distinct reputable-source domains to meet the required diversity threshold, produce ONE improved search query that is more likely to surface results from a wider variety of reputable sources. Return ONLY the query text — no quotes, no commentary.`,
    user: `Original topic: ${input.originalTopic}
Previous queries: ${input.previousQueries.join(" | ")}
Last score: ${input.lastScore} reputable domains
Last matched sites: ${hitSummary}`,
  };
}

/**
 * Build the system and user prompts for writing a research article.
 *
 * Each extracted document is included as a numbered, delimited block. Content
 * is truncated to EXTRACT_TEXT_TRUNCATE_CHARS characters per document to keep
 * the prompt within the model's context window.
 *
 * @param input - Research topic, target word count, and successfully extracted docs.
 * @returns System and user prompt strings for the writeArticle LLM call.
 */
export function writeArticlePrompt(input: ArticleInput): { system: string; user: string } {
  const sourcesText = input.docs
    .map((doc, i) => {
      // Truncate each document to avoid exceeding the model's context window.
      const truncated = (doc.text ?? "").slice(0, EXTRACT_TEXT_TRUNCATE_CHARS);
      return `[${i + 1}] ${doc.url}\n---\n${truncated}\n---`;
    })
    .join("\n");

  return {
    system: `You write concise, source-grounded research briefings.
Output format: GitHub-flavored Markdown.
- Title (H1) derived from the topic.
- ~${input.targetWords} words in the body (prose with 2-4 short sections).
- Cite claims inline as [1], [2] referring to the numbered sources list.
- End with "## Sources" followed by a numbered list of source URLs in the order they are first cited.
- Do NOT invent facts. If sources disagree, note it.`,
    user: `Topic: ${input.topic}
Sources (numbered, in the order they should be cited if used):
${sourcesText}`,
  };
}

/**
 * Build the system and user prompts for classifying source reputability.
 *
 * Each candidate is presented as a numbered block with URL, title, and snippet.
 * The system prompt instructs the model to return strictly typed JSON matching
 * ClassifyResult; llm.ts handles parse failures and falls back gracefully.
 *
 * @param input - Research topic and candidate URL/title/snippet triples.
 * @returns System and user prompt strings for the classifySources LLM call.
 */
export function classifySourcesPrompt(input: ClassifyInput): { system: string; user: string } {
  const candidateLines = input.candidates
    .map((c, i) => `[${i + 1}] ${c.url} — ${c.title}\n${c.snippet}`)
    .join("\n\n");

  return {
    system: `You are a source-reputability classifier for a research agent. For each candidate source, classify it as: "reputable" (peer-reviewed paper, government science site, university research page, recognized publisher, standards body), "blog" (personal blog, hobby site, op-ed), "news" (general-interest news organization — may be credible but is not primary research), or "other" (forum post, social, commercial product page, anything else). Return only JSON matching the requested schema. Be strict: when in doubt, prefer "news" or "other" over "reputable".`,
    user: `Topic: ${input.topic}

Candidates:
${candidateLines}

Return JSON in the format: {"verdicts": [{"url": "...", "verdict": "...", "reason": "..."}, ...]}`,
  };
}
