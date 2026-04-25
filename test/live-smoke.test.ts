/**
 * Live smoke test — only runs when RUN_LIVE=1 is set in the environment.
 *
 * This test calls real Tavily and Anthropic APIs.
 * It is skipped in normal CI runs (npm test).
 * Run it with: npm run test:live
 *
 * All imports of src/* are done INSIDE the test body via dynamic import so
 * that this file does not cause "module not found" errors in the normal
 * (non-live) test run where src/ does not exist yet.
 *
 * What it verifies:
 * - The real pipeline produces a non-empty Markdown article file on disk
 * - The file contains expected Markdown structure (H1 heading, ## Sources)
 * - The article is for a benign, well-covered academic topic
 */

import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";

// RUN_LIVE gate — all tests in this file are skipped unless the env var is set
const isLive = process.env["RUN_LIVE"] === "1";

// Track output folder so we can clean it up after the test
let outputDirToClean: string | undefined;

afterAll(async () => {
  if (outputDirToClean) {
    try {
      await fs.rm(outputDirToClean, { recursive: true, force: true });
    } catch {
      // Best effort cleanup
    }
  }
});

describe.skipIf(!isLive)("Live end-to-end smoke test", () => {
  const LIVE_TOPIC = "photosynthesis in C4 plants";

  it(
    "produces a non-empty article file on disk for a benign academic topic",
    async () => {
      // Guard: fail explicitly if keys are missing
      if (!process.env["TAVILY_API_KEY"] || !process.env["ANTHROPIC_API_KEY"]) {
        throw new Error(
          "Live test requires TAVILY_API_KEY and ANTHROPIC_API_KEY to be set."
        );
      }

      // Dynamic imports so the non-live run never tries to resolve src/*
      const { loadConfig } = await import("../src/config.js");
      const { slugify } = await import("../src/slug.js");
      const { createTavilyClient } = await import("../src/tavily.js");
      const { createLlmClient } = await import("../src/llm.js");
      const { run } = await import("../src/pipeline.js");

      const config = loadConfig();
      const slug = slugify(LIVE_TOPIC);
      const auditLogPath = path.join(config.outputDir, slug, "llm-audit.jsonl");

      const tavily = createTavilyClient(config.tavilyApiKey);
      const llm = createLlmClient(
        config.anthropicApiKey,
        config.model,
        auditLogPath
      );

      const writtenFiles = new Map<string, string>();

      const article = await run(
        {
          tavily,
          llm,
          config,
          askProceedAnyway: async () => false,
          io: {
            writeFile: async (p: string, data: string) => {
              writtenFiles.set(p, data);
              await fs.mkdir(path.dirname(p), { recursive: true });
              await fs.writeFile(p, data, "utf-8");
            },
            stdout: (_msg: string) => {
              // Suppress stdout in tests
            },
          },
        },
        LIVE_TOPIC
      );

      // Article must not be null
      expect(article).not.toBeNull();

      if (article) {
        outputDirToClean = article.outputDir;

        // Article markdown must be non-empty
        expect(article.markdown.length).toBeGreaterThan(100);

        // Must contain an H1 heading
        expect(article.markdown).toMatch(/^#\s+.+/m);

        // Must contain a Sources section
        expect(article.markdown).toContain("## Sources");

        // The file must exist on disk
        const stat = await fs.stat(article.articlePath);
        expect(stat.isFile()).toBe(true);
        expect(stat.size).toBeGreaterThan(0);

        // sources.json must be valid JSON with at least one entry
        const sourcesPath = path.join(article.outputDir, "sources.json");
        const sourcesContent = await fs.readFile(sourcesPath, "utf-8");
        const sources = JSON.parse(sourcesContent);
        expect(Array.isArray(sources)).toBe(true);
        expect(sources.length).toBeGreaterThan(0);
      }
    },
    120_000 // 2 minute timeout for real API calls
  );
});

/**
 * QE Notes on spec ambiguities encountered (for SE reference):
 *
 * 1. TOPIC/SITES INJECTION IN LIVE TESTS:
 *    The live smoke test must inject a fixed topic without blocking on stdin.
 *    The current pipeline pseudocode (section 7) calls prompts.askTopic() and
 *    prompts.askTrustedSites() internally. For testability, SE should consider
 *    adding topic/sites to PipelineDeps, or accepting them as direct parameters.
 *    Interpretation: live test passes config.defaultTrustedSites and relies on
 *    SE extending PipelineDeps or pipeline calling prompts internally.
 *
 * 2. run() RETURN TYPE ON ABORT:
 *    The spec pseudocode throws AbortError when user declines (proceedWeak=false),
 *    but pipeline tests expect null return. The public signature says Promise<Article>.
 *    Interpretation: pipeline.test.ts asserts null; SE may choose throw or null.
 *    If SE throws, pipeline.test.ts "returns null" assertions need updating to
 *    expect a rejected promise instead.
 *
 * 3. score() QUERY FIELD:
 *    ScoredResults includes a `query` field but score() only receives results and
 *    trustedSites. The pipeline must attach the query. Either score() takes query
 *    as a third param, or the pipeline constructs ScoredResults afterward.
 *    Interpretation: scoring.test.ts verifies typeof result.query === 'string'
 *    without asserting a value; SE chooses the mechanism.
 *
 * 4. prompts.ts DEPENDENCY INJECTION:
 *    The spec defines prompts as module-level functions (no factory). For pipeline
 *    tests, we vi.mock('../src/prompts.js'). This is the pattern sanctioned by
 *    section 13 ("vi.mock(...) is used only for module-level stubs where injection
 *    isn't practical"). No change needed to the spec — just documenting the approach.
 */
