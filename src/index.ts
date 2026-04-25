/**
 * Research agent entry point and interactive REPL.
 *
 * Reads user topics from stdin in a loop, runs the full research pipeline for
 * each topic, and writes the resulting article to output/<slug>/article.md.
 * The session continues until the user submits a blank line.
 *
 * Supported commands:
 *  - <any text>   — research that topic.
 *  - /help, /?    — print the help message.
 *  - /clear       — interactively delete all output folders.
 *  - <blank>      — quit the session.
 *
 * Side effects:
 *  - Reads process.env for API keys (via loadConfig).
 *  - Reads stdin / writes stdout via the Prompter.
 *  - Creates output/<slug>/ directories and writes files via pipeline.run().
 *  - Exits with code 2 on config errors; code 1 on uncaught fatal errors.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadConfig, AUDIT_LOG_FILENAME, SEARCH_AUDIT_LOG_FILENAME } from "./config.js";
import { slugify } from "./slug.js";
import { createTavilyClient } from "./tavily.js";
import { createLlmClient } from "./llm.js";
import { run } from "./pipeline.js";
import { createPrompter, type Prompter } from "./prompts.js";

/**
 * Print the help message listing all available REPL commands to stdout.
 */
function printHelp(): void {
  process.stdout.write(
    [
      "Commands:",
      "  <any text>   research that topic and write an article to output/<slug>/",
      "  /help, /?    show this help message",
      "  /clear       delete all topic folders under output/ (asks to confirm)",
      "  <blank>      quit the session",
      "",
      "During a run you may also be asked:",
      "  Proceed with weak results anyway? [y/N]   if fewer than the required",
      "  number of distinct reputable source domains were found after retries.",
      "",
    ].join("\n")
  );
}

/**
 * Handle the /clear command: list topic folders and prompt the user to confirm
 * before deleting the entire output directory.
 *
 * Prints "Nothing to clean." and returns immediately when the output directory
 * is absent or contains no subdirectories. Re-throws any unexpected filesystem
 * error other than ENOENT.
 *
 * @param prompter  - Prompter instance used to ask for deletion confirmation.
 * @param outputDir - Path to the root output directory to inspect and clear.
 */
async function handleClear(prompter: Prompter, outputDir: string): Promise<void> {
  let folders: string[];
  try {
    const entries = await fs.readdir(outputDir, { withFileTypes: true });
    folders = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      process.stdout.write("Nothing to clean.\n");
      return;
    }
    throw err;
  }

  if (folders.length === 0) {
    process.stdout.write("Nothing to clean.\n");
    return;
  }

  process.stdout.write(`Found ${folders.length} topic folder(s):\n`);
  for (const f of folders) {
    process.stdout.write(`  - ${f}\n`);
  }

  const yes = await prompter.confirm(`Delete all ${folders.length} folder(s)? [y/N] > `);
  if (!yes) {
    process.stdout.write("Aborted.\n");
    return;
  }

  await fs.rm(outputDir, { recursive: true, force: true });
  process.stdout.write("Cleared.\n");
}

/**
 * Main REPL loop: load config, set up client factories, then process topics
 * until the user quits.
 *
 * Client factories are closures that create per-topic LLM and Tavily clients
 * with audit log paths derived from the topic slug. They are created once here
 * and passed into pipeline.run() on each iteration.
 *
 * @throws Error (exit 2) if required environment variables are missing.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(2);
  }

  const prompter = createPrompter();

  /**
   * Factory that creates an LlmClient with a per-topic audit log path.
   * Called by pipeline.run() after the topic slug is known.
   */
  const llmFactory = (topic: string) => {
    const slug = slugify(topic);
    const auditLogPath = path.join(config.outputDir, slug, AUDIT_LOG_FILENAME);
    return createLlmClient(config.anthropicApiKey, config.model, auditLogPath);
  };

  /**
   * Factory that creates a TavilyClient with a per-topic audit log path.
   * Called by pipeline.run() after the topic slug is known.
   */
  const tavilyFactory = (topic: string) => {
    const slug = slugify(topic);
    const auditLogPath = path.join(config.outputDir, slug, SEARCH_AUDIT_LOG_FILENAME);
    return createTavilyClient(config.tavilyApiKey, globalThis.fetch, auditLogPath);
  };

  printHelp();

  try {
    while (true) {
      const topic = (await prompter.askTopic()).trim();
      if (!topic) {
        break;
      }

      if (topic === "/help" || topic === "/?") {
        printHelp();
        continue;
      }

      if (topic === "/clear") {
        await handleClear(prompter, config.outputDir);
        continue;
      }

      const searchAuditLogPath = path.join(
        config.outputDir,
        slugify(topic),
        SEARCH_AUDIT_LOG_FILENAME
      );

      try {
        const article = await run(
          {
            tavilyFactory,
            llmFactory,
            config,
            askProceedAnyway: prompter.askProceedAnyway,
            searchAuditLogPath,
          },
          topic
        );

        if (article === null) {
          process.stderr.write("Aborted. Next topic?\n");
        } else {
          process.stdout.write(`Article saved to: ${article.articlePath}\n`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${msg}\n`);
      }
    }
  } finally {
    // Always close the readline interface, even if the loop throws.
    prompter.close();
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Fatal error: ${msg}\n`);
  process.exit(1);
});
