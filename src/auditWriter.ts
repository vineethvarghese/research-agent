/**
 * Shared dual-audit writer factory.
 *
 * Produces a single async function that, given a typed record, appends:
 *  1. One JSON line to a machine-readable .jsonl file.
 *  2. One formatted text block to a human-readable .txt sidecar file.
 *
 * The two appends are completely independent — a failure in either path emits
 * a stderr warning and does NOT propagate to the caller. Audit logging is
 * advisory; it must never cause a research run to fail or throw.
 *
 * Side effects: each call to the returned function performs up to two
 * fs.appendFile() operations. The parent directories of jsonlPath and txtPath
 * must exist before the first write (pipeline.ts creates them via mkdir).
 *
 * Used by:
 *  - llm.ts      for LlmAuditRecord
 *  - tavily.ts   for TavilyAuditRecord
 *  - pipeline.ts for ReputabilityAuditRecord
 */
import * as fs from "node:fs/promises";

/**
 * Create a reusable dual-audit writer for a specific record type.
 *
 * @param jsonlPath - Absolute path to the .jsonl audit file. One JSON line is
 *   appended per call; the file is created if it does not exist.
 * @param txtPath   - Absolute path to the human-readable .txt sidecar file.
 *   One formatted text block is appended per call.
 * @param format    - Function that converts a record to a formatted text string.
 *   Called once per write; receives `width` as its second argument.
 * @param width     - Column width passed to `format` for word-wrapping.
 * @returns An async function that accepts a record and writes to both files.
 *   The returned promise always resolves (never rejects); errors are logged to stderr.
 */
export function createDualAuditWriter<R>(
  jsonlPath: string,
  txtPath: string,
  format: (record: R, width: number) => string,
  width: number
): (record: R) => Promise<void> {
  return async function appendRecord(record: R): Promise<void> {
    // JSONL write — swallow errors with a stderr warning.
    try {
      await fs.appendFile(jsonlPath, JSON.stringify(record) + "\n", "utf-8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Warning: failed to append audit record to ${jsonlPath}: ${reason}\n`);
    }

    // Human-readable sidecar — independent; swallow errors separately.
    try {
      const formatted = format(record, width);
      await fs.appendFile(txtPath, formatted, "utf-8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Warning: failed to append audit text record to ${txtPath}: ${reason}\n`);
    }
  };
}
