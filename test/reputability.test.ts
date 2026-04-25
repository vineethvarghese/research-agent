/**
 * Tests for src/reputability.ts — isBlocklistedDomain(url)
 *
 * Covers: exact matches, subdomain matches, non-blocklisted domains,
 * unparseable URLs, partial-name non-matches, and case insensitivity.
 */

import { describe, it, expect } from "vitest";
import { isBlocklistedDomain } from "../src/reputability.js";

describe("isBlocklistedDomain()", () => {
  // -------------------------------------------------------------------------
  // Exact blocklisted domain matches — one it.each over representative entries
  // -------------------------------------------------------------------------

  it.each([
    "https://medium.com/@user/some-post",
    "https://substack.com/some/path",
    "https://wordpress.com/some/path",
    "https://blogspot.com/some/path",
    "https://ghost.io/some/path",
    "https://dev.to/some/post",
    "https://hashnode.com/some/path",
    "https://hashnode.dev/some/path",
    "https://notion.site/some/page",
    "https://tumblr.com/some/post",
    "https://wix.com/some/page",
    "https://squarespace.com/some/page",
    "https://linkedin.com/pulse/some-article",
    "https://quora.com/some/question",
    "https://reddit.com/r/science/comments/abc",
    "https://stackoverflow.com/questions/12345",
  ])("returns true for blocklisted domain: %s", (url) => {
    expect(isBlocklistedDomain(url)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Subdomain matches
  // -------------------------------------------------------------------------

  it.each([
    "https://foo.medium.com/@user/post",
    "https://bar.substack.com/p/some-issue",
    "https://myblog.wordpress.com/2024/post",
    "https://user.hashnode.dev/my-article",
    "https://mysite.notion.site/page-id",
    "https://deep.nested.reddit.com/path",
  ])("returns true for subdomain of blocklisted domain: %s", (url) => {
    expect(isBlocklistedDomain(url)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Non-blocklisted reputable domains
  // -------------------------------------------------------------------------

  it.each([
    "https://arxiv.org/abs/1234.56789",
    "https://www.nature.com/articles/s41586-024-001",
    "https://nasa.gov/mission/overview",
    "https://ieeexplore.ieee.org/document/9999999",
    "https://dl.acm.org/doi/10.1145/abc123",
    "https://scholar.google.com/scholar?q=test",
    "https://www.nih.gov/some/research",
    "https://pubmed.ncbi.nlm.nih.gov/12345678/",
  ])("returns false for reputable domain: %s", (url) => {
    expect(isBlocklistedDomain(url)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Partial-name non-matches — no substring matching
  // -------------------------------------------------------------------------

  it.each([
    "https://notmedium.com/some/path",
    "https://mymedium.com/article",
    "https://xsubstack.com/some-path",
    "https://noreddit.com/thread/abc",
  ])("returns false for domain that contains but is not a blocklisted name: %s", (url) => {
    expect(isBlocklistedDomain(url)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Case insensitivity
  // -------------------------------------------------------------------------

  it.each([
    "HTTPS://MEDIUM.COM/x",
    "https://Reddit.COM/r/science",
    "https://Foo.SubStack.Com/p/test",
  ])("returns true case-insensitively: %s", (url) => {
    expect(isBlocklistedDomain(url)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Unparseable / invalid URLs
  // -------------------------------------------------------------------------

  it("returns false for a plain string that is not a URL", () => {
    expect(isBlocklistedDomain("not a url")).toBe(false);
  });
});
