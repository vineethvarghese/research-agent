/**
 * Search-result scoring based on source diversity.
 *
 * The pipeline measures quality by counting distinct registrable domains
 * (e.g. "nature.com", "arxiv.org") rather than raw result count. This rewards
 * breadth of sourcing over multiple hits from the same site.
 *
 * Exported functions:
 *  - registrableDomain  — parse a URL and return its eTLD+1 heuristic.
 *  - score              — group results by domain and compute a diversity score.
 */
import type { SearchResult, ScoredResults, SiteHit } from "./types.js";

/**
 * Return the last two DNS labels of a URL's hostname (e.g. "arxiv.org").
 *
 * This is a simplified heuristic — it takes the final two labels only and is
 * NOT a full Public Suffix List (PSL) implementation. Compound TLDs such as
 * ".co.uk" or ".ac.uk" are handled incorrectly (they return "co.uk" instead of
 * the true registrable domain). Callers that need accurate eTLD+1 extraction
 * should use a PSL-aware library instead.
 *
 * @param url - Any absolute URL string.
 * @returns The two-label registrable domain, or null if the URL cannot be parsed
 *   or has fewer than two hostname labels.
 */
export function registrableDomain(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  const parts = hostname.split(".");
  if (parts.length < 2) {
    return null;
  }

  const last = parts[parts.length - 1] ?? "";
  const secondLast = parts[parts.length - 2] ?? "";
  return `${secondLast}.${last}`;
}

/**
 * Score search results by counting distinct registrable domains.
 *
 * - `points` equals the number of unique domains found across all result URLs.
 *   The pipeline compares this against AgentConfig.minPoints to decide whether
 *   to retry with a refined query.
 * - `hitsBySite` groups all parseable URLs under their registrable domain.
 * - `matchedUrls` is the flat list of all URLs that could be parsed; it is
 *   passed directly to tavily.extract(). URLs that fail URL parsing are
 *   silently dropped and will not appear in any output.
 *
 * @param results - Raw search results from the Tavily client.
 * @returns Scored and grouped results; allResults is the original array unchanged.
 */
export function score(results: SearchResult[]): ScoredResults {
  const domainMap = new Map<string, string[]>();

  for (const result of results) {
    const domain = registrableDomain(result.url);
    if (domain === null) {
      continue;
    }

    const existing = domainMap.get(domain);
    if (existing !== undefined) {
      existing.push(result.url);
    } else {
      domainMap.set(domain, [result.url]);
    }
  }

  const hitsBySite: SiteHit[] = [];
  const matchedUrls: string[] = [];

  for (const [site, urls] of domainMap) {
    hitsBySite.push({ site, urls });
    for (const url of urls) {
      matchedUrls.push(url);
    }
  }

  return {
    allResults: results,
    hitsBySite,
    // points = number of distinct registrable domains
    points: hitsBySite.length,
    matchedUrls,
  };
}
