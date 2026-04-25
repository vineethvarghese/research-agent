/**
 * Static domain blocklist check for the reputability filter.
 *
 * This module provides the first, cheapest tier of source filtering: an O(n)
 * lookup against a hardcoded list of blog/forum/social domains that are
 * unconditionally excluded before the LLM classifier ever sees them. This
 * saves API budget by not sending obviously low-quality URLs to the model.
 *
 * The second tier (LLM classification of the remaining candidates) lives in
 * pipeline.ts (applyReputabilityFilter) and llm.ts (classifySources).
 */
import { BLOG_DOMAIN_BLOCKLIST } from "./config.js";
import { registrableDomain } from "./scoring.js";

/**
 * Return true if the URL's registrable domain appears in BLOG_DOMAIN_BLOCKLIST.
 *
 * Unparseable URLs are treated as NOT blocklisted — they are passed on to the
 * LLM classifier, which will typically label them "other". This is intentional:
 * a parse failure should not silently discard a potentially valid source.
 *
 * @param url - Absolute URL string of a search result.
 * @returns True if the domain is on the static blocklist; false otherwise.
 */
export function isBlocklistedDomain(url: string): boolean {
  const domain = registrableDomain(url);
  if (domain === null) {
    return false;
  }
  return (BLOG_DOMAIN_BLOCKLIST as readonly string[]).includes(domain);
}
