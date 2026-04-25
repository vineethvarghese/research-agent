/**
 * URL-slug generation for per-topic output directory names.
 *
 * Converts a free-text research topic into a filesystem-safe, human-readable
 * string used as the directory name under output/. The same slug is produced
 * deterministically from the same topic string, so re-running with the same
 * topic always resolves to the same directory.
 */

/**
 * Maximum character length of a generated slug.
 *
 * Kept well below common filesystem limits (255 bytes) and short enough to
 * remain readable in directory listings. Slugs that would exceed this are
 * truncated at a word boundary (any trailing hyphen is stripped after the cut).
 */
export const MAX_SLUG_LENGTH = 60;

/**
 * Convert a research topic string into a filesystem-safe slug.
 *
 * Rules applied in order:
 *  1. Lowercase the input.
 *  2. Replace any run of non-alphanumeric characters with a single hyphen.
 *  3. Strip leading and trailing hyphens.
 *  4. Truncate to MAX_SLUG_LENGTH characters.
 *  5. Strip any trailing hyphen left by the truncation.
 *
 * @param topic - The user's free-text research topic.
 * @returns A lowercase, hyphen-separated slug of at most MAX_SLUG_LENGTH characters.
 *
 * @example
 * slugify("Quantum Computing & Error Correction")
 * // => "quantum-computing-error-correction"
 */
export function slugify(topic: string): string {
  const raw = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, "");
  return raw;
}
