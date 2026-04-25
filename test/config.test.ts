/**
 * Tests for src/config.ts
 *
 * Covers: slugify(), MAX_SLUG_LENGTH constant, loadConfig() env-var validation.
 * slugify() is a pure function — no mocking required.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { slugify, MAX_SLUG_LENGTH } from "../src/slug.js";

// ---------------------------------------------------------------------------
// slugify()
// ---------------------------------------------------------------------------

describe("slugify()", () => {
  it("lowercases and replaces spaces with hyphens", () => {
    expect(slugify("CRISPR gene editing in plants 2024")).toBe(
      "crispr-gene-editing-in-plants-2024"
    );
  });

  it("collapses punctuation and whitespace to a single hyphen", () => {
    expect(slugify("foo, bar! baz")).toBe("foo-bar-baz");
  });

  it.each([
    ["  leading spaces", "leading-spaces"],
    ["trailing spaces  ", "trailing-spaces"],
    ["(bracketed topic)", "bracketed-topic"],
  ])("strips edge hyphens: %s → %s", (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  it("caps output at MAX_SLUG_LENGTH characters without a trailing hyphen", () => {
    const longTopic =
      "a very long topic that goes well beyond sixty characters in total length here";
    const result = slugify(longTopic);
    expect(result.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(result).not.toMatch(/-$/);
  });

  it("produces only lowercase alphanumeric characters and hyphens", () => {
    const result = slugify("CRISPR gene editing in plants (2024)!");
    expect(result).toMatch(/^[a-z0-9-]+$/);
  });

  it("handles unicode by producing a safe slug (only lowercase ASCII chars)", () => {
    const result = slugify("Über die Dinge");
    expect(result).toMatch(/^[a-z0-9-]*$/);
  });
});

// ---------------------------------------------------------------------------
// loadConfig() — env-var validation
// ---------------------------------------------------------------------------

describe("loadConfig()", () => {
  let originalTavily: string | undefined;
  let originalAnthropic: string | undefined;

  beforeEach(() => {
    originalTavily = process.env["TAVILY_API_KEY"];
    originalAnthropic = process.env["ANTHROPIC_API_KEY"];
  });

  afterEach(() => {
    if (originalTavily === undefined) {
      delete process.env["TAVILY_API_KEY"];
    } else {
      process.env["TAVILY_API_KEY"] = originalTavily;
    }
    if (originalAnthropic === undefined) {
      delete process.env["ANTHROPIC_API_KEY"];
    } else {
      process.env["ANTHROPIC_API_KEY"] = originalAnthropic;
    }
  });

  it("throws when TAVILY_API_KEY is missing", async () => {
    const { loadConfig } = await import("../src/config.js");
    delete process.env["TAVILY_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-test";
    expect(() => loadConfig()).toThrow(/TAVILY_API_KEY/);
  });

  it("throws when ANTHROPIC_API_KEY is missing", async () => {
    const { loadConfig } = await import("../src/config.js");
    process.env["TAVILY_API_KEY"] = "tvly-test";
    delete process.env["ANTHROPIC_API_KEY"];
    expect(() => loadConfig()).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("returns a valid AgentConfig when both keys are present", async () => {
    const { loadConfig } = await import("../src/config.js");
    process.env["TAVILY_API_KEY"] = "tvly-test-key";
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-test-key";
    const config = loadConfig();
    expect(config.tavilyApiKey).toBe("tvly-test-key");
    expect(config.anthropicApiKey).toBe("sk-ant-test-key");
    expect(config.minPoints).toBeGreaterThan(0);
    expect(config.maxRetries).toBeGreaterThan(0);
  });
});
