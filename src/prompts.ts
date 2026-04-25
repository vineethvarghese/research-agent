/**
 * Interactive terminal prompter for the research agent REPL.
 *
 * Wraps Node's readline/promises interface to produce a Prompter object that
 * the top-level REPL (index.ts) uses for all user interaction. The readline
 * instance is shared across all prompts within a session; call close() when
 * the session ends to release stdin.
 *
 * Side effects: reads from process.stdin and writes to process.stdout. Blocks
 * the event loop on each question until the user submits a line.
 */
import { createInterface } from "node:readline/promises";

/**
 * Interface for all user-facing prompts in the research agent session.
 *
 * Defined as an interface (rather than returning a plain object type) so that
 * tests can supply a mock prompter without a readline dependency.
 */
export interface Prompter {
  /** Prompt for a research topic. Returns empty string when the user submits a blank line (quit signal). */
  askTopic(): Promise<string>;
  /**
   * Ask whether to proceed despite the scored results being below the minimum
   * reputable-source threshold. Loops until the user answers "y" or "n".
   * @returns True if the user confirms they want to proceed with weak results.
   */
  askProceedAnyway(): Promise<boolean>;
  /**
   * Generic yes/no confirmation prompt. Loops on invalid input;
   * empty input is treated as "no".
   * @param question - The prompt string shown to the user (should end with "[y/N] > " by convention).
   * @returns True for "y"/"yes", false for "n"/"no" or empty input.
   */
  confirm(question: string): Promise<boolean>;
  /** Close the underlying readline interface, releasing stdin. */
  close(): void;
}

/**
 * Create a Prompter backed by process.stdin / process.stdout.
 *
 * The returned object holds a single readline Interface for the entire session.
 * All prompt methods are non-concurrent — do not call two methods simultaneously
 * as readline does not support parallel questions on the same interface.
 *
 * @returns A fully initialized Prompter ready for interactive use.
 */
export function createPrompter(): Prompter {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  async function askTopic(): Promise<string> {
    const answer = await rl.question("Topic (blank to quit) > ");
    return answer.trim();
  }

  /**
   * Repeatedly prompt "Proceed with weak results anyway? [y/N]" until the user
   * gives a valid yes/no answer. Ignores blank input and unrecognized strings.
   */
  async function askProceedAnyway(): Promise<boolean> {
    while (true) {
      const answer = await rl.question("Proceed with weak results anyway? [y/N] > ");
      const normalized = answer.trim().toLowerCase();
      if (normalized === "y" || normalized === "yes") {
        return true;
      }
      if (normalized === "n" || normalized === "no") {
        return false;
      }
    }
  }

  /**
   * Repeatedly prompt with `question` until the user gives a valid yes/no answer.
   * Empty input counts as "no" so the user can press Enter to decline.
   */
  async function confirm(question: string): Promise<boolean> {
    while (true) {
      const answer = (await rl.question(question)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") {
        return true;
      }
      if (answer === "n" || answer === "no" || answer === "") {
        return false;
      }
    }
  }

  function close(): void {
    rl.close();
  }

  return { askTopic, askProceedAnyway, confirm, close };
}
