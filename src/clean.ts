/**
 * Standalone output-cleanup utility (invoked via `npm run clean`).
 *
 * Provides two deletion modes:
 *  - `npm run clean`           — interactive: list all topic folders and ask
 *    for confirmation before deleting the entire output/ directory.
 *  - `npm run clean -- <slug>` — non-interactive: delete one named topic folder.
 *
 * This script is separate from index.ts because its /clear command only operates
 * within an active REPL session. clean.ts can be run any time, including from CI
 * scripts that need to reset output state.
 *
 * Side effects: reads process.argv, reads/writes the filesystem, reads stdin,
 * writes to stdout. Exits with code 1 on unhandled errors.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { OUTPUT_DIR } from "./config.js";

/**
 * Return a sorted list of subdirectory names in outputDir, or an empty array
 * if the directory does not exist (ENOENT is treated as "nothing to clean").
 *
 * @param outputDir - Path to the root output directory.
 * @returns Sorted array of subdirectory names; empty if the directory is absent.
 * @throws Any error other than ENOENT (e.g. permission denied).
 */
async function listTopicFolders(outputDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(outputDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

/**
 * Prompt the user with `question` and loop until they answer "y", "n", or press Enter.
 * Empty input is treated as "no". The readline interface is opened and closed
 * within this function to avoid holding stdin open unnecessarily.
 *
 * @param question - The prompt string (should end with "[y/N] > " by convention).
 * @returns True for "y"/"yes", false for "n"/"no" or empty input.
 */
async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = (await rl.question(question)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no" || answer === "") return false;
    }
  } finally {
    rl.close();
  }
}

/**
 * Delete a single topic folder identified by its slug.
 *
 * @param slug      - The topic slug (subdirectory name under outputDir).
 * @param outputDir - Root output directory path.
 */
async function deleteOneTopic(slug: string, outputDir: string): Promise<void> {
  const target = path.join(outputDir, slug);
  await fs.rm(target, { recursive: true, force: true });
  process.stdout.write(`Deleted ${target}\n`);
}

/**
 * Interactively delete all topic folders under outputDir.
 *
 * Lists the folders, asks for confirmation, then removes the entire outputDir
 * tree. Prints a message and returns without prompting if outputDir is empty
 * or does not exist.
 *
 * @param outputDir - Root output directory path.
 */
async function deleteAll(outputDir: string): Promise<void> {
  const folders = await listTopicFolders(outputDir);
  if (folders.length === 0) {
    process.stdout.write(`No topic folders to clean in ${outputDir}/\n`);
    return;
  }

  process.stdout.write(`Found ${folders.length} topic folder(s) in ${outputDir}/:\n`);
  for (const f of folders) {
    process.stdout.write(`  - ${f}\n`);
  }

  const yes = await confirm(`Delete all ${folders.length} folder(s)? [y/N] > `);
  if (!yes) {
    process.stdout.write("Aborted.\n");
    return;
  }

  await fs.rm(outputDir, { recursive: true, force: true });
  process.stdout.write(`Deleted ${outputDir}/\n`);
}

async function main(): Promise<void> {
  const slugArg = process.argv[2];
  if (slugArg) {
    await deleteOneTopic(slugArg, OUTPUT_DIR);
    return;
  }
  await deleteAll(OUTPUT_DIR);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Fatal: ${msg}\n`);
  process.exit(1);
});
