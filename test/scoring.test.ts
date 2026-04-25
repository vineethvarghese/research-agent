/**
 * Tests for src/scoring.ts
 *
 * Covers: score(), registrableDomain()
 * All functions are pure — no mocking required.
 *
 * New semantics (post-pivot):
 *   score(results) counts DISTINCT registrable domains across all URLs.
 *   Threshold "≥ 3" means ≥ 3 unique source domains.
 *   matchedUrls = every URL for which a domain could be parsed (all parseable URLs).
 *   Unparseable URLs are silently dropped.
 *   matchSite() has been deleted from the module.
 */

import { describe, it, expect } from "vitest";
import { score, registrableDomain } from "../src/scoring.js";
import type { SearchResult } from "../src/types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeResult(url: string): SearchResult {
  return { title: "Test", url, snippet: "test snippet" };
}

// ---------------------------------------------------------------------------
// registrableDomain()
// ---------------------------------------------------------------------------

describe("registrableDomain()", () => {
  it.each([
    ["https://arxiv.org/abs/123", "arxiv.org"],
    ["https://www.nature.com/articles/foo", "nature.com"],
    ["https://export.arxiv.org/abs/456", "arxiv.org"],
    ["https://dl.acm.org/doi/10.1145/123", "acm.org"],
  ])("strips subdomain and returns registrable domain: %s → %s", (url, expected) => {
    expect(registrableDomain(url)).toBe(expected);
  });

  it("returns null for a non-URL string", () => {
    expect(registrableDomain("not a url at all")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// score() — distinct-domain counting semantics
// ---------------------------------------------------------------------------

describe("score() — distinct registrable-domain count", () => {
  it("returns 0 points and empty matches for zero results", () => {
    const result = score([]);
    expect(result.points).toBe(0);
    expect(result.matchedUrls).toHaveLength(0);
    expect(result.hitsBySite).toHaveLength(0);
  });

  it("points equal distinct domain count: 5 URLs across 4 domains → 4 points", () => {
    const results = [
      makeResult("https://arxiv.org/abs/1"),
      makeResult("https://arxiv.org/abs/2"),        // same domain as above
      makeResult("https://www.nature.com/a"),        // nature.com = second domain
      makeResult("https://ieeexplore.ieee.org/1"),  // ieee.org = third domain
      makeResult("https://dl.acm.org/doi/abc"),     // acm.org = fourth domain
    ];
    const result = score(results);
    expect(result.points).toBe(4);
    expect(result.hitsBySite).toHaveLength(4);
  });

  it("returns 1 point for three URLs all from the same domain", () => {
    const results = [
      makeResult("https://arxiv.org/abs/1"),
      makeResult("https://arxiv.org/abs/2"),
      makeResult("https://arxiv.org/abs/3"),
    ];
    const result = score(results);
    expect(result.points).toBe(1);
  });

  it("drops an unparseable URL — it does not contribute to any domain", () => {
    const results = [
      makeResult("not a url"),
      makeResult("https://arxiv.org/abs/1"),
    ];
    const result = score(results);
    expect(result.points).toBe(1);
    expect(result.matchedUrls).toHaveLength(1);
    expect(result.matchedUrls).not.toContain("not a url");
    expect(result.hitsBySite).toHaveLength(1);
  });

  it("is case-insensitive on the host: HTTPS://ARXIV.ORG/abs/1 counts as arxiv.org", () => {
    const result = score([makeResult("HTTPS://ARXIV.ORG/abs/1")]);
    expect(result.points).toBe(1);
    expect(result.hitsBySite[0]!.site).toBe("arxiv.org");
  });

  it("subdomain grouping: export.arxiv.org and arxiv.org group under one arxiv.org entry", () => {
    const results = [
      makeResult("https://export.arxiv.org/abs/a"),
      makeResult("https://arxiv.org/abs/b"),
    ];
    const result = score(results);
    expect(result.points).toBe(1);
    expect(result.hitsBySite).toHaveLength(1);
    expect(result.hitsBySite[0]!.site).toBe("arxiv.org");
    expect(result.hitsBySite[0]!.urls).toHaveLength(2);
  });

  it("matchedUrls contains all parseable URLs and allResults includes unparseable ones", () => {
    const results = [
      makeResult("https://arxiv.org/abs/1"),
      makeResult("not a url"),
    ];
    const result = score(results);
    expect(result.matchedUrls).toHaveLength(1);
    expect(result.allResults).toHaveLength(2);
  });

  it("accumulates all URLs for a domain in hitsBySite, not just one", () => {
    const results = [
      makeResult("https://arxiv.org/abs/1"),
      makeResult("https://arxiv.org/abs/2"),
      makeResult("https://arxiv.org/abs/3"),
    ];
    const result = score(results);
    const arxivHit = result.hitsBySite.find((h) => h.site === "arxiv.org");
    expect(arxivHit?.urls).toHaveLength(3);
  });
});
