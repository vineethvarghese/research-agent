# Research Agent — Design Document

Status: Proposed (Week 3)
Owner-approved decisions incorporated as fixed constraints.
Author: Principal Engineer review pass.

---

## 1. Overview

The Research Agent is a command-line TypeScript application that takes a research topic from a user, searches the web via the Tavily API, scores results by distinct source domain count, refines the query via Claude when fewer than 6 unique reputable domains appear, extracts full text from matched sources, and synthesizes a roughly 500-word Markdown article with inline numbered citations. Results are filtered through a two-stage reputability check (fast blocklist + LLM classifier) before scoring. It exists to turn a vague "I want to learn about X" into a short, source-grounded briefing drawn from a diverse set of reputable sources — automatically retrying when the initial results are too domain-narrow.

---

## 2. Goals / Non-goals

### Goals
- Single-command boot: `npx tsx src/index.ts` (runtime: Node.js 20+) launches an interactive REPL-style session. The agent keeps asking for topics until the user submits a blank line; one command drives the full session.
- Deterministic, inspectable scoring so the user can see *why* results qualified.
- User is prompted only for the topic; scoring is whitelist-free.
- Up to 3 LLM-driven refinement retries when score is below threshold.
- Always produce an artifact on disk (`output/<slug>/article.md` plus `sources.json` and a timestamped run log) and to stdout.
- All network I/O (Tavily, Anthropic) is mockable for unit tests.
- Fail loudly and clearly when env vars are missing.
- Reject blog/social-platform results before counting toward distinct-domain score.

### Non-goals
- No persistent database, cache, or session state across runs.
- No web UI; CLI only.
- No PDF parsing beyond what Tavily `/extract` returns.
- No multi-turn conversational refinement — refinement is automatic, LLM-driven.
- No automated fact-checking beyond source-diversity scoring.
- No user-configurable domain whitelist — scoring is source-diversity based.
- No auth / multi-user concerns.
- No `.env` file loading; env must be exported in the shell.
- No automated rating/ranking of research quality beyond reputable/non-reputable classification.

---

## 3. User flow (sample CLI transcript)

```
$ export TAVILY_API_KEY=tvly-...
$ export ANTHROPIC_API_KEY=sk-ant-...
$ npx tsx src/index.ts   # or: npm start

Research Agent (Week 3)
-----------------------
Topic (blank to quit) > retrieval augmented generation evaluation benchmarks

Crafting search query...
Searching with: "retrieval-augmented generation evaluation benchmarks RAG datasets"

Searching Tavily (depth=advanced, max_results=10)...
Received 10 results.

Reputability filter: 2 blocklisted, 6 classified reputable, 6 kept.

Scoring results (distinct source domains):
  arxiv.org                  : 4 URLs
  acm.org                    : 1 URL
Total: 2 distinct domains (threshold 6). Score below threshold.

Refining query (retry 1/3)...
New query: "RAG retrieval augmented generation benchmark evaluation datasets 2024"

Searching Tavily...
Reputability filter: 0 blocklisted, 8 classified reputable, 8 kept.
Scoring results (distinct source domains):
  arxiv.org                  : 3 URLs
  nature.com                 : 2 URLs
  nasa.gov                   : 1 URL
  acl.org                    : 1 URL
  dl.acm.org                 : 1 URL
  ieee.org                   : 1 URL
Total: 6 distinct domains (threshold 6). Threshold met.

Extracting text from 6 matched URLs via Tavily /extract...
  [OK]    arxiv.org/abs/2404.12345
  [OK]    arxiv.org/abs/2405.09876
  [FAIL]  ieee.org/document/10234567 (timeout) — skipping
  [OK]    ...
5 of 6 extractions succeeded.

Writing article (Claude sonnet-4-6, ~500 words)...
Article saved to: output/retrieval-augmented-generation-evaluation-benchmarks/article.md
  + sources.json
  + run-20260424-093112.log

========== ARTICLE ==========
# Retrieval Augmented Generation: Evaluation Benchmarks

...500 words of Markdown...

## Sources
1. https://arxiv.org/abs/2404.12345
2. https://arxiv.org/abs/2405.09876
3. https://dl.acm.org/doi/10.1145/...
...
=============================

Topic (blank to quit) > 
$
```

After the article is saved and echoed, the agent immediately prompts for the next topic. Submitting a blank line exits cleanly with code 0. Errors on a given topic (API failure, extraction failure, user answering N at the proceed-anyway prompt) print a message and loop back to the topic prompt without killing the session.

When the retry cap is hit without meeting the threshold:

```
Retry 3/3 completed. 2 distinct reputable domains (threshold 6).
Proceed with weak results anyway? [y/N] > y
Extracting...
```

---

## 4. System architecture

```
                  +-----------------------------+
                  |           User CLI          |
                  +--------------+--------------+
                                 |
                                 v
                  +-----------------------------+
                  |          index.ts           |
                  |  outer loop + Prompter      |  <-- owns createPrompter() lifecycle
                  |  - prompter.askTopic()      |      and drives the session until blank input
                  |  - prompter.close()         |
                  +--------------+--------------+
                                 |
                                 v (per-topic iteration)
                  +-----------------------------+
                  |         pipeline.ts         |
                  |   run(deps, topic)          |
                  |   orchestrates steps 2-6    |
                  +---+-------+-------+-------+-+
                      |       |       |       |
          +-----------+ +-----+---+ +-+-----+ +--------------+
          v             v         v   v                       v
  +---------------+  +-----------+ +-----------------+  +--------------+
  |  tavily.ts    |  | scoring.ts| | reputability.ts |  |   config.ts  |
  |  search()     |  | score()   | | isBlocklisted() |  | constants +  |
  |  extract()    |  |           | +-----------------+  | env loading  |
  +-------+-------+  +-----------+         (called       +--------------+
          |                                BEFORE
          v                               scoring)        +--------------+
     Tavily API                                           |   llm.ts     |
     (/search, /extract)                                  | craftQuery() |
                                                          | refineQ()    |
                                                          | writeArt()   |
                                                          | classifySrc()|
                                                          +------+-------+
                                                                 |
                                                                 v
                                                          Anthropic API
                                                          (messages, sonnet-4-6)

              Utility (used by both llm.ts and tavily.ts):
              +-------------------------------+
              |       auditFormat.ts          |
              |  formatLlmRecord()            |
              |  formatTavilyRecord()         |
              |  formatReputabilityRecord()   |
              +-------------------------------+

                 Retry loop (max 3) on low score:
                 search -> reputabilityFilter -> score -> (refine) -> search ...
                 Once score >= 6 or user opts in:
                 extract -> writeArticle -> stdout + output/<topic-slug>/
                            (article.md, sources.json, llm-audit.jsonl/txt,
                             search-audit.jsonl/txt, run-<ts>.log)
```

Data flows left-to-right, top-to-bottom. `index.ts` owns the outer loop and the `Prompter` instance; it passes `prompter.askProceedAnyway` to `pipeline.run()` via `PipelineDeps`. `pipeline.ts` is the only module that calls the leaf modules (`tavily`, `llm`, `scoring`, `reputability`); they have no knowledge of each other. `auditFormat.ts` is a pure utility with no knowledge of pipeline logic. Two additional utilities sit below the diagram: `auditWriter.ts` (shared dual-writer factory consumed by `llm.ts`, `tavily.ts`, and `pipeline.ts`; replaces the three hand-rolled JSONL+`.txt` appenders) and `llmPrompts.ts` (pure prompt-builder functions consumed by `llm.ts`; no SDK dependency, no pipeline knowledge).

---

## 4a. Sequence diagrams

The three diagrams below cover the control-flow shapes the pipeline can take. They are scoped to the messages that matter for understanding *when* each module is called; `config.ts` and `types.ts` are intentionally omitted. Diagrams use Mermaid `sequenceDiagram` blocks, which render natively in GitHub and VS Code Markdown preview.

### 4a.1 Happy path (score >= 6 on first try)

The user runs the CLI, answers the topic prompt, and the pipeline returns a passing score on its first search — no retries, no weak-results prompt. The article is written to the per-topic folder and echoed to stdout. After saving, the loop immediately prompts for the next topic.

```mermaid
sequenceDiagram
    actor User
    participant index
    participant prompts
    participant pipeline
    participant tavily
    participant scoring
    participant llm
    participant Anthropic
    participant FS

    User->>index: npx tsx src/index.ts
    index->>prompts: createPrompter()
    loop "until blank topic"
    index->>prompts: askTopic()
    prompts-->>index: topic
    index->>pipeline: run(deps, topic)
    pipeline->>llm: craftInitialQuery(topic)
    llm->>Anthropic: POST /messages
    Anthropic-->>llm: {query}
    llm-->>pipeline: query
    pipeline->>tavily: search(query)
    tavily-->>pipeline: results
    pipeline->>llm: classifySources(candidates)
    llm->>Anthropic: POST /messages
    Anthropic-->>llm: verdicts
    llm-->>pipeline: verdicts
    alt classifySources fails
        Note over pipeline: warn + treat all blocklist-clean candidates as reputable
    end
    pipeline->>scoring: score(reputableResults)
    scoring-->>pipeline: scored (points >= 6)
    pipeline->>tavily: extract(matchedUrls)
    tavily-->>pipeline: docs
    pipeline->>llm: writeArticle(topic, docs)
    llm-->>pipeline: markdown
    pipeline-->>index: Article
    index->>FS: mkdir output/<slug>/ & write article.md, sources.json, run-<ts>.log
    index->>User: print article to stdout
    end
    Note over index,prompts: blank topic breaks loop; prompter.close() in finally
```

### 4a.2 Retry path (score < 6, refine, retry succeeds)

The first search scores below threshold. The pipeline asks the LLM for a refined query and loops. On the second iteration the score passes and the loop exits. Same tail (extract, writeArticle, write) as the happy path — omitted here for focus.

```mermaid
sequenceDiagram
    actor User
    participant index
    participant prompts
    participant pipeline
    participant tavily
    participant scoring
    participant llm
    participant Anthropic

    User->>index: npx tsx src/index.ts
    index->>prompts: askTopic()
    prompts-->>index: topic
    index->>pipeline: run(deps, topic)
    pipeline->>llm: craftInitialQuery(topic)
    llm->>Anthropic: POST /messages
    Anthropic-->>llm: {query}
    llm-->>pipeline: query

    loop retry up to MAX_RETRIES
        pipeline->>tavily: search(query)
        tavily-->>pipeline: results
        pipeline->>llm: classifySources(candidates)
        llm->>Anthropic: POST /messages
        Anthropic-->>llm: verdicts
        llm-->>pipeline: verdicts
        alt classifySources fails
            Note over pipeline: warn + treat all blocklist-clean candidates as reputable
        end
        pipeline->>scoring: score(reputableResults)
        scoring-->>pipeline: scored (points < 6)
        pipeline->>llm: refineQuery(originalQuery, weakResults)
        llm-->>pipeline: newQuery
        pipeline->>tavily: search(newQuery)
        tavily-->>pipeline: results
        pipeline->>llm: classifySources(candidates)
        llm->>Anthropic: POST /messages
        Anthropic-->>llm: verdicts
        llm-->>pipeline: verdicts
        alt classifySources fails
            Note over pipeline: warn + treat all blocklist-clean candidates as reputable
        end
        pipeline->>scoring: score(reputableResults)
        scoring-->>pipeline: scored (points >= 6)
    end

    Note over pipeline: exit loop, continue to extract + writeArticle
```

### 4a.3 Exhaustion path (MAX_RETRIES hit, user prompted)

Three search/score iterations all return weak results. The pipeline asks the user whether to proceed anyway. If yes, it extracts and synthesizes on the weak set; if no, it returns `null` and `index` prints "Aborted. Next topic?" and loops back to the topic prompt — the session continues.

```mermaid
sequenceDiagram
    actor User
    participant index
    participant prompts
    participant pipeline
    participant tavily
    participant scoring
    participant llm
    participant Anthropic
    participant FS

    index->>pipeline: run(deps, topic)
    pipeline->>llm: craftInitialQuery(topic)
    llm->>Anthropic: POST /messages
    Anthropic-->>llm: {query}
    llm-->>pipeline: query

    loop retry up to MAX_RETRIES (all weak)
        pipeline->>tavily: search(query)
        tavily-->>pipeline: results
        pipeline->>llm: classifySources(candidates)
        llm->>Anthropic: POST /messages
        Anthropic-->>llm: verdicts
        llm-->>pipeline: verdicts
        alt classifySources fails
            Note over pipeline: warn + treat all blocklist-clean candidates as reputable
        end
        pipeline->>scoring: score(reputableResults)
        scoring-->>pipeline: scored (points < 6)
        pipeline->>llm: refineQuery(...)
        llm-->>pipeline: newQuery
    end

    pipeline->>prompts: deps.askProceedAnyway()
    prompts-->>pipeline: answer

    alt user says "yes"
        pipeline->>tavily: extract(matchedUrls)
        tavily-->>pipeline: docs
        pipeline->>llm: writeArticle(topic, docs)
        llm-->>pipeline: markdown
        pipeline-->>index: Article (weak=true)
        index->>FS: write article.md, sources.json, run-<ts>.log
    else user says "no"
        pipeline-->>index: null
        index->>User: print "Aborted. Next topic?"
        Note over index: loop continues — session does not exit
    end
```

---

## 5. Module breakdown

### `src/index.ts`
- **Responsibility**: CLI entrypoint. Creates a single `Prompter` via `createPrompter()` and drives the outer `while` loop: prompts for a topic, breaks on blank input, and calls `pipeline.run(deps, topic)` for each iteration. Per-topic errors (thrown exceptions or `null` return from an aborted run) are caught and printed to stderr; the loop continues. Calls `prompter.close()` in a `finally` block. Also builds `llmFactory` (pointing each topic's client at `output/<slug>/llm-audit.jsonl`) and `tavilyFactory` (pointing each topic's client at `output/<slug>/search-audit.jsonl`), and passes both — along with `askProceedAnyway: prompter.askProceedAnyway` — to `pipeline.run()` via `PipelineDeps`.
- **Public surface**:
  ```ts
  // side-effect module — invoked via `npx tsx src/index.ts` (or `npm start`)
  // no exports
  ```
- **Does NOT**: contain pipeline logic or any API calls directly.

### `src/config.ts`
- **Responsibility**: Read env vars, define constants, produce an immutable `AgentConfig`. Fails fast with a clear message if required env vars are missing.
- **Public surface**:
  ```ts
  export const MIN_POINTS: number;           // 6 (tuned up after reputability filter added)
  export const MAX_RETRIES: number;
  export const ARTICLE_TARGET_WORDS: number;
  export const TAVILY_SEARCH_DEPTH: "basic" | "advanced";
  export const TAVILY_MAX_RESULTS: number;
  export const ANTHROPIC_MODEL: string;
  export const OUTPUT_DIR: string;
  export const SEARCH_AUDIT_LOG_FILENAME: string; // "search-audit.jsonl"
  export const BLOG_DOMAIN_BLOCKLIST: readonly string[]; // 16 known blog/social platform domains
  export const LLM_AUDIT_TEXT_FILENAME: string;   // "llm-audit.txt"
  export const SEARCH_AUDIT_TEXT_FILENAME: string; // "search-audit.txt"
  export const AUDIT_WRAP_WIDTH: number;           // 100

  export function loadConfig(): AgentConfig;
  ```
- **Does NOT**: parse CLI args, prompt the user, load `.env` files, or own `slugify` / `MAX_SLUG_LENGTH` (moved to `src/slug.ts`).

### `src/slug.ts`
- **Responsibility**: Slug derivation from topic strings. Owns `slugify` and `MAX_SLUG_LENGTH`.
- **Public surface**:
  ```ts
  export const MAX_SLUG_LENGTH: number; // 60

  /**
   * Convert a topic into a filesystem-safe slug.
   * Rules: lowercase, alphanumeric + hyphens, collapse whitespace and
   * punctuation to "-", strip leading/trailing hyphens, cap at
   * MAX_SLUG_LENGTH (60) chars.
   * e.g. "CRISPR gene editing in plants (2024)"
   *      -> "crispr-gene-editing-in-plants-2024"
   */
  export function slugify(topic: string): string;
  ```
- **Does NOT**: perform I/O, call APIs, or depend on any other `src/` module.

### `src/types.ts`
- **Responsibility**: Shared TypeScript types that cross module boundaries.
- **Public surface**: see section 6.
- **Does NOT**: contain runtime code.

### `src/tavily.ts`
- **Responsibility**: Thin typed wrapper around Tavily `/search` and `/extract`. Accepts a `fetch`-like function for injection so tests can mock. When an `auditLogPath` is provided, both `search` and `extract` are wrapped to append one `TavilyAuditRecord` (see section 6) to that path after every call, and also write a human-readable sidecar `.txt` file (`search-audit.txt`) via `auditFormat.formatTavilyRecord`.
- **Public surface**:
  ```ts
  export interface TavilyClient {
    search(query: string, opts?: SearchOptions): Promise<SearchResult[]>;
    extract(urls: string[]): Promise<ExtractedDoc[]>;
  }
  export function createTavilyClient(
    apiKey: string,
    fetchImpl?: typeof fetch,  // must be supplied explicitly when auditLogPath is used
    auditLogPath?: string,     // if set, appends one TavilyAuditRecord per call (+ sidecar .txt)
  ): TavilyClient;
  ```
  **Argument-order note**: `fetchImpl` is positional before `auditLogPath` to preserve backward compatibility with existing tests. Production callers that want audit logging must pass `globalThis.fetch` explicitly as the second argument.
- **Audit behavior**: Records `timestamp`, `function`, `durationMs`, and per-call metadata (see `TavilyAuditRecord`). Logs URL + title only — no content snippets. Audit appends are delegated to a `createDualAuditWriter` instance (from `auditWriter.ts`): the JSONL and `.txt` writes are independent; failure of either is swallowed with a `console.warn` and does not abort the run.
- **Does NOT**: score, filter, retry, know about trusted sites, or log full extracted content or search result snippets.

### `src/llm.ts`
- **Responsibility**: Thin typed wrapper around Anthropic Messages API for four prompt tasks: crafting an initial search query targeting diverse reputable sources, refining a query when fewer than 6 distinct reputable source domains appear, classifying candidate sources by reputability, and writing the final article with inline `[1]`, `[2]` citations and a `## Sources` section. Also owns the audit-log wrapper that records every LLM call to `llm-audit.jsonl` and a human-readable sidecar `llm-audit.txt`. All prompt strings are imported from `llmPrompts.ts`. Anthropic response content and usage extraction are consolidated in a private `parseAnthropicResponse()` helper (replacing four previously duplicated copies). Audit appends are delegated to a `createDualAuditWriter` instance (from `auditWriter.ts`) rather than hand-rolled appenders.
- **Public surface**:
  ```ts
  export interface LlmClient {
    craftInitialQuery(topic: string): Promise<string>;
    refineQuery(input: RefineInput): Promise<string>;
    writeArticle(input: ArticleInput): Promise<string>; // raw markdown
    classifySources(input: ClassifyInput): Promise<ClassifyResult>;
  }
  export function createLlmClient(
    apiKey: string,
    model: string,
    auditLogPath: string,                 // per-topic llm-audit.jsonl path
    fetchImpl?: typeof fetch,
  ): LlmClient;
  ```
- **Audit wrapper pattern**: All four public methods call through a private `audited()` helper with the signature:
  ```ts
  async function audited<T>(
    fnName: LlmAuditRecord["function"],
    systemPrompt: string,
    userPrompt: string,
    call: () => Promise<{ text: string; inputTokens: number; outputTokens: number }>,
  ): Promise<string>;
  ```
  The helper records `timestamp`, `fnName`, `model`, the prompts, wall-clock `durationMs`, and either `response` (on success) or `error` (on failure, re-thrown after logging). Appends are delegated to the `createDualAuditWriter` instance — one call writes `JSON.stringify(record) + "\n"` to `auditLogPath` (JSONL) and `auditFormat.formatLlmRecord(record, width)` to `llm-audit.txt` (the sidecar) independently. Write failures are swallowed with a `console.warn` and never abort the run (see section 10). The private `parseAnthropicResponse()` helper centralizes content and usage extraction from the SDK response, replacing four previously duplicated code paths.
- **Fallback for `craftInitialQuery`**: if the LLM call throws, the wrapper still writes an audit record with `error` populated, then the public `craftInitialQuery` catches the error, logs `Warning: query-crafting LLM call failed; using raw topic as query.` to stderr, and returns the raw `topic` string.
- **`classifySources` parse fallback**: strips markdown code fences from the response before `JSON.parse`. On any parse or shape failure, logs a warning and returns `verdict: "other"` for all candidates (see section 10).
- **Does NOT**: know about Tavily, scoring, file I/O beyond the audit log append, or directory creation (that is the pipeline's responsibility).

### `src/scoring.ts`
- **Responsibility**: Pure functions for counting distinct registrable domains across all parseable URLs.
- **Public surface**:
  ```ts
  export function registrableDomain(url: string): string | null;
  export function score(results: SearchResult[]): ScoredResults;
  ```
  JSDoc on `registrableDomain` now explicitly documents that this is a simplified two-label heuristic (hostname minus the last two labels), not a full Public Suffix List-aware implementation. Edge cases such as `co.uk` or `github.io` are noted as not handled correctly.
- **Does NOT**: perform I/O, call APIs, mutate inputs, or filter against any domain whitelist.

### `src/reputability.ts`
- **Responsibility**: Fast blocklist check against known blog/social platforms. Used by `pipeline.ts` as the first stage of the reputability filter, before the LLM classifier.
- **Public surface**:
  ```ts
  export function isBlocklistedDomain(url: string): boolean;
  ```
  Returns `true` if the URL's registrable domain matches an entry in `BLOG_DOMAIN_BLOCKLIST`. Unparseable URLs return `false` (the LLM classifier handles them as "other").
- **Does NOT**: perform I/O, call APIs, or make network requests.

### `src/auditFormat.ts`
- **Responsibility**: Format audit records as human-readable text blocks for the sidecar `.txt` files. Used by `llm.ts` (for `LlmAuditRecord`), `tavily.ts` (for `TavilyAuditRecord`), and `pipeline.ts` (for `ReputabilityAuditRecord`). Layout: banner divider → timestamp/function/model/duration/tokens header → labeled sections (SYSTEM PROMPT, USER PROMPT, RESPONSE or ERROR) with two-space indent and word-wrapping at `AUDIT_WRAP_WIDTH` columns.
- **Public surface**:
  ```ts
  export function wordWrap(text: string, width: number): string;
  export function formatLlmRecord(r: LlmAuditRecord, width: number): string;
  export function formatTavilyRecord(r: TavilyAuditRecord, width: number): string;
  export function formatReputabilityRecord(r: ReputabilityAuditRecord, width: number): string;
  ```
- **Does NOT**: perform I/O. Callers are responsible for writing the returned string to disk.

### `src/auditWriter.ts`
- **Responsibility**: Generic dual-writer factory. Appends one JSONL line AND one formatted text block per record, with independent error handling for each.
- **Public surface**:
  ```ts
  export function createDualAuditWriter<R>(
    jsonlPath: string,
    txtPath: string,
    format: (record: R, width: number) => string,
    width: number,
  ): (record: R) => Promise<void>;
  ```
  Returns a single async function. Calling that function appends `JSON.stringify(record) + "\n"` to `jsonlPath` and `format(record, width)` to `txtPath`. Each append is independent: failure of either is swallowed with a `console.warn` and never aborts the caller.
- **Does NOT**: own any file paths, know about LLM or Tavily record shapes, or throw on write failure.

### `src/llmPrompts.ts`
- **Responsibility**: Pure LLM prompt builders. Separates prompt engineering (stable, reviewable) from SDK wiring.
- **Public surface**:
  ```ts
  export function craftInitialQueryPrompt(topic: string): { system: string; user: string };
  export function refineQueryPrompt(input: RefineInput): { system: string; user: string };
  export function writeArticlePrompt(input: ArticleInput): { system: string; user: string };
  export function classifySourcesPrompt(input: ClassifyInput): { system: string; user: string };
  ```
  Each function returns a `{ system, user }` pair ready to pass to the Anthropic Messages API.
- **Does NOT**: call the Anthropic SDK, depend on any other `src/` module except `types.ts`.

### `src/prompts.ts`
- **Responsibility**: Interactive readline prompts. Wraps Node's `readline/promises`. Exports only the `createPrompter()` factory; there are no module-level prompt exports.
- **Public surface**:
  ```ts
  export interface Prompter {
    askTopic(): Promise<string>;       // prints "Topic (blank to quit) > ", returns trimmed input
    askProceedAnyway(): Promise<boolean>;
    close(): void;
  }

  export function createPrompter(): Prompter;
  ```
  Callers create one `Prompter` instance (in `index.ts`) and pass `prompter.askProceedAnyway` to `PipelineDeps`. Tests inject a fake `Prompter` via `PipelineDeps` rather than `vi.mock`.
- **Does NOT**: call external APIs or interpret user input beyond trimming.

### `src/pipeline.ts`
- **Responsibility**: Orchestrates the per-topic workflow: search, apply reputability filter, score by distinct reputable domains, retry with refined query, extract, synthesize, write output. Topic is received as an explicit parameter; the module does not prompt the user directly. As its very first step (before any LLM call), it computes `slug = slugify(topic)` (imported from `src/slug.ts`) and ensures `output/<slug>/` exists via `fs.mkdir(outDir, { recursive: true })` so the LLM audit log has somewhere to land. The private `applyReputabilityFilter` helper is called between `tavily.search()` and `scoring.score()` on every iteration. `run()` is now ~35 lines of linear narrative, with implementation delegated to three file-private helpers: `resolveClients()` (validates and materialises `PipelineDeps`), `searchWithRetry()` (encapsulates the reputability-filter/score/refine loop), and `persistArtifacts()` (writes `article.md`, `sources.json`, and the run log). The internal timestamp helper was renamed from `timestamp()` to `runTimestampSuffix()` to clarify its purpose. `appendReputabilityRecord` was replaced with a `createDualAuditWriter`-based writer returned by `makeReputabilityWriter()`.
- **Public surface**:
  ```ts
  export interface PipelineDeps {
    /** Pre-built client; used by tests that inject a fake TavilyClient directly. */
    tavily?: TavilyClient;
    /** Factory called after the topic slug is known; used by index.ts to wire
     *  the per-topic search-audit.jsonl path. Parallel to llmFactory — exactly
     *  one of tavily/tavilyFactory must be provided. */
    tavilyFactory?: (topic: string) => TavilyClient;
    /** Pre-built client; used by tests that inject a fake LlmClient directly. */
    llm?: LlmClient;
    /** Factory called after the topic slug is known; used by index.ts to wire
     *  the per-topic audit-log path. Mutually exclusive with `llm` — exactly
     *  one must be provided; `run()` throws if neither is present. */
    llmFactory?: (topic: string) => LlmClient;
    config: AgentConfig;
    io?: {
      writeFile: (path: string, data: string) => Promise<void>;
      stdout: (msg: string) => void;
    };
    /** Path to the search audit JSONL; the reputability record is appended here
     *  (and to the co-located search-audit.txt). When absent, no reputability
     *  audit record is written. */
    searchAuditLogPath?: string;
    /** Callback supplied by the caller (index.ts passes prompter.askProceedAnyway).
     *  Called when all retries are exhausted and results are below threshold. */
    askProceedAnyway: () => Promise<boolean>;
  }
  export async function run(deps: PipelineDeps, topic: string): Promise<Article | null>;
  ```
  `topic` is an explicit parameter — the pipeline no longer calls `askTopic()` internally. Returns `null` when the user declines to proceed after all retries are exhausted (the "user abort" path). Returns an `Article` on success.
- **`applyReputabilityFilter` (private)**: (1) splits results into blocklisted (dropped) and candidates; (2) calls `llm.classifySources` on candidates; (3) keeps only those with `verdict === "reputable"`. On classifier failure: catches the error, writes a stderr warning matching `/reputability classifier failed/`, treats all blocklist-clean candidates as reputable (graceful degradation), and still writes a `ReputabilityAuditRecord` with `error` populated.
- **Factory resolution**: if `tavilyFactory` is provided, pipeline calls it after computing the slug (so the factory can wire `search-audit.jsonl` to the correct per-topic path) — parallel to `llmFactory`. Both factories are called in the same step, immediately after `fs.mkdir` creates the output folder.
- **Does NOT**: construct clients (injected), hard-code constants (reads from `config`), import from `prompts.ts`, or prompt the user directly.

---

## 6. Data types

All types live in `src/types.ts`.

```ts
// --- Config ---
export interface AgentConfig {
  tavilyApiKey: string;
  anthropicApiKey: string;
  model: string;
  minPoints: number;
  maxRetries: number;
  articleTargetWords: number;
  tavilySearchDepth: "basic" | "advanced";
  tavilyMaxResults: number;
  outputDir: string;
}

// --- Tavily search ---
export interface SearchOptions {
  depth?: "basic" | "advanced";
  maxResults?: number;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;      // Tavily's `content` field, truncated
  score?: number;       // Tavily's own relevance score (0-1), optional
  publishedDate?: string;
}

// --- Scoring ---
export interface SiteHit {
  site: string;         // e.g. "arxiv.org"
  urls: string[];       // every matched URL under that site
}

export interface ScoredResults {
  allResults: SearchResult[];
  hitsBySite: SiteHit[];     // all domains with >=1 parseable URL (no whitelist filter)
  points: number;            // distinct registrable domain count (hitsBySite.length)
  matchedUrls: string[];     // flattened list from hitsBySite
}

// --- Tavily extract ---
export interface ExtractedDoc {
  url: string;
  ok: boolean;
  text?: string;         // present when ok
  error?: string;        // present when !ok
}

// --- LLM I/O ---
export interface RefineInput {
  originalTopic: string;
  previousQueries: string[];
  lastScore: number;
  lastHits: SiteHit[];   // all domains seen in the last search (not filtered by any whitelist)
}

export interface ArticleInput {
  topic: string;
  targetWords: number;
  docs: ExtractedDoc[];  // only ok=true docs are passed
}

// --- Final artifact ---
export interface Article {
  topic: string;
  markdown: string;      // full article body incl. "## Sources" section
  sources: SourceRecord[]; // structured source list (also serialized to sources.json)
  outputDir: string;     // per-topic folder, e.g. "output/<slug>"
  articlePath: string;   // "<outputDir>/article.md"
  weak: boolean;         // true if user proceeded below threshold
}

// Serialized one-per-entry into sources.json alongside article.md
export interface SourceRecord {
  url: string;
  title: string;
  site: string;          // the registrable domain (e.g. "arxiv.org")
  points: number;        // contribution to the distinct-domain count (0 or 1)
}

// --- Reputability ---
export interface ClassifyInput {
  topic: string;
  candidates: Array<{ url: string; title: string; snippet: string }>;
}

export interface SourceVerdict {
  url: string;
  verdict: "reputable" | "blog" | "news" | "other";
  reason: string;
}

export interface ClassifyResult {
  verdicts: SourceVerdict[];
}

// One JSON object per line is appended to output/<slug>/search-audit.jsonl
// for every call to the reputability filter (alongside TavilyAuditRecords).
export interface ReputabilityAuditRecord {
  timestamp: string;
  function: "reputabilityFilter";
  durationMs: number;
  totalCandidates: number;
  blocklisted: string[];
  classified: Array<{ url: string; verdict: "reputable" | "blog" | "news" | "other"; reason: string }>;
  kept: string[];
  error?: string;  // populated when classifySources failed; kept[] reflects the fallback set
}

// --- LLM audit log ---
// One JSON object per line is appended to output/<slug>/llm-audit.jsonl
// for every LLM call (craftInitialQuery, refineQuery, writeArticle, classifySources).
export interface LlmAuditRecord {
  timestamp: string;              // ISO 8601
  function: 'craftInitialQuery' | 'refineQuery' | 'writeArticle' | 'classifySources';
  model: string;                  // e.g. 'claude-sonnet-4-6'
  systemPrompt: string;           // the system prompt used
  userPrompt: string;             // the user message content
  response: string;               // full assistant response text
  inputTokens: number;            // from API usage field — required; pipeline coerces undefined to 0
  outputTokens: number;           // from API usage field — required; pipeline coerces undefined to 0
  durationMs: number;             // wall-clock call duration
  error?: string;                 // if the call failed, populated instead of response
}

// --- Tavily audit log ---
// One JSON object per line is appended to output/<slug>/search-audit.jsonl
// for every Tavily search() and extract() call when the client is configured
// with an auditLogPath (i.e. in production via tavilyFactory). Logs URL + title
// only — no content snippets — to keep the file small.
export interface TavilyAuditRecord {
  timestamp: string;                    // ISO 8601
  function: 'search' | 'extract';
  durationMs: number;
  /** present on success */
  resultCount?: number;
  /** top-level hits: url + title only, no content dump */
  results?: Array<{ url: string; title?: string }>;
  /** for 'search' */
  query?: string;
  searchDepth?: string;
  maxResults?: number;
  /** for 'extract' */
  urlsRequested?: string[];
  extractedOk?: number;
  extractedFailed?: number;
  /** populated instead of results when the call throws */
  error?: string;
}
```

---

## 7. Control flow pseudocode

### `index.ts` outer loop

```ts
const prompter = createPrompter()
try {
  while (true) {
    const topic = await prompter.askTopic()
    if (topic === '') break
    try {
      const article = await run({ ..., askProceedAnyway: prompter.askProceedAnyway }, topic)
      if (article === null) stderr('Aborted. Next topic?')
      else stdout(`Article saved to: ${article.articlePath}`)
    } catch (e) { stderr(`Error: ${e.message}`) }
  }
} finally { prompter.close() }
```

### `pipeline.run(deps, topic)` pseudocode

`run()` is now ~35 lines of linear narrative. Topic is received as an explicit parameter; no `askTopic()` call occurs inside. Implementation detail is delegated to three file-private helpers: `resolveClients()`, `searchWithRetry()`, and `persistArtifacts()`.

```ts
async function run(deps, topic): Promise<Article | null> {
  const { config } = deps;

  // validate deps — throws if neither llm/llmFactory nor tavily/tavilyFactory provided
  resolveClients(deps);  // (validation only at this stage; clients materialised after mkdir)

  // Ensure per-topic output folder exists BEFORE any LLM/Tavily call — both
  // audit logs (llm-audit.jsonl, search-audit.jsonl) need a valid parent
  // directory.
  const slug = slugify(topic);  // imported from src/slug.ts
  const outDir = path.join(config.outputDir, slug);
  await fs.mkdir(outDir, { recursive: true });

  // Resolve clients from factories now that the slug (and therefore audit paths) are known.
  const tavily = deps.tavily ?? deps.tavilyFactory!(slug);
  const llm    = deps.llm    ?? deps.llmFactory!(slug);

  // Craft the initial Tavily search query via the LLM (fallbacks to raw topic
  // on error — see llm.ts and section 10).
  print("Crafting search query...");
  let query = await llm.craftInitialQuery(topic);
  print(`Searching with: "${query}"`);

  // searchWithRetry: encapsulates the reputability-filter/score/refine loop.
  // Returns the final ScoredResults (possibly below threshold if retries exhausted).
  const scored = await searchWithRetry(topic, query, tavily, llm, config, deps.searchAuditLogPath);

  // Post-loop guard
  let proceedWeak = false;
  if (scored.points < config.minPoints) {
    proceedWeak = await deps.askProceedAnyway();
    if (!proceedWeak) {
      return null;  // user declined — index.ts prints "Aborted. Next topic?" and loops
    }
  }

  // Extract + synthesize
  const extracted = await tavily.extract(scored.matchedUrls);
  const okDocs = extracted.filter(d => d.ok);
  if (okDocs.length === 0) {
    throw new Error("All extractions failed; cannot synthesize article.");
  }
  const markdown = await llm.writeArticle({
    topic,
    targetWords: config.articleTargetWords,
    docs: okDocs,
  });

  // persistArtifacts: writes article.md, sources.json, run-<runTimestampSuffix()>.log
  // Per-topic folder was already created at pipeline start so that llm-audit.jsonl
  // could be written during LLM calls.
  const sources = await persistArtifacts({ outDir, topic, markdown, scored, okDocs, deps });
  deps.io.stdout(markdown);

  return {
    topic,
    markdown,
    sources,
    outputDir: outDir,
    articlePath: path.join(outDir, "article.md"),
    weak: proceedWeak,
  };
}
```

Internal helper sketch for `searchWithRetry` (file-private):

```ts
async function searchWithRetry(topic, initialQuery, tavily, llm, config, searchAuditLogPath) {
  let query = initialQuery;
  const previousQueries: string[] = [];
  let scored: ScoredResults;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    previousQueries.push(query);
    const rawResults = await tavily.search(query, {
      depth: config.tavilySearchDepth,
      maxResults: config.tavilyMaxResults,
    });

    // Two-stage reputability filter (runs before scoring):
    // 1. Drop URLs whose registrable domain is in BLOG_DOMAIN_BLOCKLIST.
    // 2. Call llm.classifySources on survivors; keep only verdict === "reputable".
    // On classifier failure: warn, keep all blocklist-clean candidates (graceful degradation),
    // write a ReputabilityAuditRecord with error populated via makeReputabilityWriter().
    const filteredResults = await applyReputabilityFilter(
      topic, rawResults, llm, searchAuditLogPath
    );

    scored = scoring.score(filteredResults);
    printScoreTable(scored);

    if (scored.points >= config.minPoints) break;
    if (attempt === config.maxRetries) break;

    query = await llm.refineQuery({
      originalTopic: topic,
      previousQueries,
      lastScore: scored.points,
      lastHits: scored.hitsBySite,
    });
    print(`Refining (retry ${attempt + 1}/${config.maxRetries}): "${query}"`);
  }

  return scored!;
}
```

---

## 8. External APIs

### 8.1 Tavily `/search`
- **Endpoint**: `POST https://api.tavily.com/search`
- **Auth**: `api_key` in JSON body.
- **Request**:
  ```json
  {
    "api_key": "<TAVILY_API_KEY>",
    "query": "retrieval augmented generation benchmarks",
    "search_depth": "advanced",
    "max_results": 10,
    "include_answer": false,
    "include_raw_content": false
  }
  ```
- **Response shape used**:
  ```json
  {
    "query": "...",
    "results": [
      {
        "title": "...",
        "url": "https://arxiv.org/abs/...",
        "content": "snippet text",
        "score": 0.87,
        "published_date": "2024-05-10"
      }
    ]
  }
  ```
- Mapped to `SearchResult[]` inside `tavily.ts`.
- Every call is audit-logged to `search-audit.jsonl` when the client is configured with an `auditLogPath` (i.e. in production via `tavilyFactory`).

### 8.2 Tavily `/extract`
- **Endpoint**: `POST https://api.tavily.com/extract`
- **Request**:
  ```json
  {
    "api_key": "<TAVILY_API_KEY>",
    "urls": ["https://arxiv.org/abs/2404.12345", "..."],
    "extract_depth": "advanced"
  }
  ```
- **Response**:
  ```json
  {
    "results": [
      { "url": "...", "raw_content": "..." }
    ],
    "failed_results": [
      { "url": "...", "error": "timeout" }
    ]
  }
  ```
- Mapped to `ExtractedDoc[]` with `ok: true|false`.
- Every call is audit-logged to `search-audit.jsonl` when the client is configured with an `auditLogPath` (i.e. in production via `tavilyFactory`).

### 8.3 Anthropic Messages API
- **Model**: `claude-sonnet-4-6` (chosen: cheaper and faster than Opus; good for both refinement and 500-word synthesis).
- **Endpoint**: `POST https://api.anthropic.com/v1/messages`
- **Headers**: `x-api-key`, `anthropic-version: 2023-06-01`, `content-type: application/json`.

**Initial-query prompt sketch** (system + user):
```
SYSTEM: You are an expert research librarian and scientist with deep
experience helping academics locate high-quality peer-reviewed papers.
Given a broad research topic from a non-expert user, write ONE concise
web-search query (no more than 15 words) that is most likely to surface
canonical, high-signal results from diverse reputable sources.

Guidelines:
- Prefer canonical / technical terminology over colloquial phrasing.
- Include specific methods, model names, or key author surnames when
  they are strongly associated with the topic.
- Avoid quotes, boolean operators, site: filters, or date ranges —
  this query is consumed by Tavily, not Google advanced syntax.
- Output ONLY the query text. No preamble, no quotes, no explanation.

USER: Research topic: {{topic}}

Expected output: a single line, e.g.
  retrieval-augmented generation evaluation benchmarks RAG datasets
```

**Refinement prompt sketch** (system + user):

> Note: the phrase "fewer than three" in the prompt below reflects the original system prompt text in `src/llm.ts` as of this writing. The scoring threshold (`MIN_POINTS`) is currently 6; the prompt wording is a known minor inconsistency that does not affect behavior (the prompt guides query diversity, not an exact number).

```
SYSTEM: You are a research-query refinement assistant. Given the original
topic, the list of previously tried queries, and the fact that they
returned too few distinct source domains (fewer than three), produce ONE
improved search query that is more likely to surface results from a wider
variety of reputable sources. Return ONLY the query text — no quotes, no
commentary.

USER: Original topic: {{topic}}
Previous queries: {{previousQueries.join(" | ")}}
Last score: {{lastScore}}/{{minPoints}}
Last matched sites: {{hitsBySite summary}}
```

**Article-writing prompt sketch**:
```
SYSTEM: You write concise, source-grounded research briefings.
Output format: GitHub-flavored Markdown.
- Title (H1) derived from the topic.
- ~{{targetWords}} words in the body (prose with 2-4 short sections).
- You MUST cite claims inline as [1], [2] etc., where each number
  refers to the corresponding entry in the numbered sources list below.
  Every claim must have at least one inline citation.
- End with "## Sources" followed by a numbered list of source URLs in the
  order they are first cited. This section is required.
- Do NOT invent facts. If sources disagree, note it.

USER: Topic: {{topic}}
Sources (numbered, in the order they should be cited if used):
[1] {{docs[0].url}}
---
{{docs[0].text (truncated to N chars)}}
---
[2] {{docs[1].url}}
...
```

**classifySources prompt sketch** (system + user):
```
SYSTEM: You are a source-reputability classifier for a research agent. For each
candidate source, classify it as: "reputable" (peer-reviewed paper, government
science site, university research page, recognized publisher, standards body),
"blog" (personal blog, hobby site, op-ed), "news" (general-interest news
organization — may be credible but is not primary research), or "other" (forum
post, social, commercial product page, anything else). Return only JSON matching
the requested schema. Be strict: when in doubt, prefer "news" or "other" over
"reputable".

USER: Topic: {{topic}}

Candidates:
[1] {{url}} — {{title}}
{{snippet}}

[2] {{url}} — {{title}}
{{snippet}}
...

Return JSON in the format:
{"verdicts": [{"url": "...", "verdict": "...", "reason": "..."}, ...]}
```

Expected response shape (JSON, possibly wrapped in markdown code fences — fences are stripped before parsing):
```json
{
  "verdicts": [
    { "url": "https://arxiv.org/...", "verdict": "reputable", "reason": "peer-reviewed preprint" },
    { "url": "https://medium.com/...", "verdict": "blog", "reason": "personal tech blog" }
  ]
}
```

On any JSON parse failure or unexpected shape, `classifySources` falls back to returning `verdict: "other"` for all candidates and logs a stderr warning. This fallback propagates up to `applyReputabilityFilter`, which then falls back to treating all blocklist-clean candidates as reputable (see section 7 and section 10).

Token-budget note: each extracted doc will be truncated to approximately 8,000 characters (~2,000 tokens) before being included, to stay well within the model's context window even with 6+ sources. See section 14.

---

## 9. Configuration constants

Defined in `src/config.ts`:

```ts
export const MIN_POINTS = 6;   // minimum distinct reputable source domains required before
                                // proceeding. Currently set to 6 (tuned for stricter diversity
                                // after the reputability filter was added; pre-filter default was 3).
export const MAX_RETRIES = 3;
export const ARTICLE_TARGET_WORDS = 500;
export const TAVILY_SEARCH_DEPTH = "advanced" as const;
export const TAVILY_MAX_RESULTS = 10;
export const ANTHROPIC_MODEL = "claude-sonnet-4-6";
export const OUTPUT_DIR = "output";
export const AUDIT_LOG_FILENAME = "llm-audit.jsonl";
export const SEARCH_AUDIT_LOG_FILENAME = "search-audit.jsonl";
export const EXTRACT_TEXT_TRUNCATE_CHARS = 8_000;
export const TAVILY_BASE_URL = "https://api.tavily.com";
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const REQUEST_TIMEOUT_MS = 30_000;

// Reputability filter
export const BLOG_DOMAIN_BLOCKLIST = [
  "medium.com", "substack.com", "wordpress.com", "blogspot.com",
  "ghost.io", "dev.to", "hashnode.com", "hashnode.dev",
  "notion.site", "tumblr.com", "wix.com", "squarespace.com",
  "linkedin.com",      // covers linkedin.com/pulse (personal long-form)
  "quora.com", "reddit.com",
  "stackoverflow.com", // opinion/Q&A, not primary research
] as const;
// 16 entries. Rationale: fast O(n) reject before paying an LLM call for obvious non-research
// sources. The LLM classifier is the second line of defense for anything not in this list.

// Audit sidecar filenames and formatting
export const LLM_AUDIT_TEXT_FILENAME = "llm-audit.txt";       // human-readable sidecar for llm-audit.jsonl
export const SEARCH_AUDIT_TEXT_FILENAME = "search-audit.txt"; // human-readable sidecar for search-audit.jsonl
export const AUDIT_WRAP_WIDTH = 100;                          // column width for word-wrapped audit sections
```

Defined in `src/slug.ts`:

```ts
export const MAX_SLUG_LENGTH = 60;  // max characters in a derived topic slug
```

Env vars (read via `process.env`):
- `TAVILY_API_KEY` (required)
- `ANTHROPIC_API_KEY` (required)
- `RUN_LIVE` (optional, test-only)

---

## 10. Error handling

| Failure mode | Behavior |
|---|---|
| `TAVILY_API_KEY` or `ANTHROPIC_API_KEY` unset (i.e. `process.env.X === undefined`) | `loadConfig()` throws; `index.ts` prints `Missing env var: X. Export it and retry.` and exits code 2. |
| Tavily `/search` HTTP 4xx | Throw with status + body excerpt; pipeline aborts, exit code 1. No retry (4xx is usually auth or malformed). |
| Tavily `/search` HTTP 5xx or network error | Retry up to 2 times with exponential backoff (500ms, 1500ms). If still failing, abort. |
| Tavily `/search` returns 0 results | Treat as score=0, let retry loop kick in (refine query). After retry cap, prompt user whether to proceed (there'll be no URLs — in that case abort with clear message). |
| Anthropic `/messages` HTTP 4xx | Abort with error message; exit code 1. |
| Anthropic `/messages` HTTP 5xx / timeout | Retry up to 2 times with exponential backoff. |
| `craftInitialQuery` LLM call fails (any error after SDK retries) | Log `Warning: query-crafting LLM call failed; using raw topic as query.` to stderr. Fall back to using the raw user topic as the first Tavily query. Audit record is still written with `error` populated. Pipeline continues normally. |
| Audit log write fails (`llm-audit.jsonl` EACCES, ENOSPC, etc.) | Log `Warning: failed to append LLM audit record: <reason>` to stderr and continue. Do NOT abort the research run just because the audit log cannot be written — the article is the primary artifact. |
| Sidecar `.txt` write fails (`llm-audit.txt` or `search-audit.txt`) | Log a separate `Warning: failed to append LLM/Tavily audit text record: <reason>` to stderr and continue. The `.txt` write is independent of the `.jsonl` write — one failing does not block the other, and neither blocks the run. |
| Reputability classifier LLM call fails (any error from `classifySources`) | Log `Warning: reputability classifier failed; using unfiltered results. <reason>` to stderr. Treat all blocklist-clean candidates as reputable (same as pre-classifier baseline). Write a `ReputabilityAuditRecord` with `error` populated. Research continues normally. |
| `classifySources` JSON response unparseable or wrong shape | Inside `llm.ts`: strip markdown fences and attempt `JSON.parse`. On failure, log `Warning: classifySources output unparseable; treating all candidates as 'other'.` and return `verdict: "other"` for every candidate. This bubbles up to the pipeline's classifier-failure catch block, which applies the graceful fallback. |
| Some URLs fail `/extract` | Log each `[FAIL] <url> (reason)`; continue with successful ones. If ALL fail, abort with "no extractable sources." |
| Extracted text is empty / too short | Still included; flagged by LLM prompt instructions to not invent content. |
| User submits blank topic at loop prompt | `index.ts` breaks the loop and exits cleanly with code 0. |
| User answers N at `askProceedAnyway` | `pipeline.run()` returns `null`; `index.ts` prints `Aborted. Next topic?`; loop continues — session does not exit. |
| Pipeline throws mid-run (API error, extraction failure, etc.) | Caught by `index.ts` per-iteration handler; `Error: <message>` printed to stderr; loop continues with next topic. |
| User Ctrl-C mid-prompt | `readline` rejects; `prompter.close()` runs via `finally`; process exits. |
| `output/` directory does not exist | Created recursively before writing. |
| `output/<slug>/` folder already exists (re-run on same topic) | Idempotent: reuse the folder. `article.md` and `sources.json` are overwritten; a new `run-<timestamp>.log` is added alongside any previous logs. No prompt, no rename. |
| Filesystem write fails (EACCES, ENOSPC, etc.) | Log `Failed to write <path>: <reason>`, still echo the article to stdout so content is not lost, then exit non-zero (code 1). |
| Write failure on output file | Print error and still echo article to stdout; exit code 1 but the content is not lost. |

---

## 11. Directory layout

```
Week3/
├── DESIGN.md                  (this file)
├── README.md                  (written by DE later; usage + env var setup)
├── package.json
├── tsconfig.json              (required; Node+tsx need it for path + lib config)
├── vitest.config.ts           (optional; test config)
├── .nvmrc                     (pins Node 20+ for contributors using nvm)
├── src/
│   ├── index.ts               (entrypoint)
│   ├── config.ts
│   ├── slug.ts                (slugify helper and MAX_SLUG_LENGTH)
│   ├── types.ts
│   ├── tavily.ts
│   ├── llm.ts
│   ├── scoring.ts
│   ├── reputability.ts        (fast blocklist check)
│   ├── auditFormat.ts         (human-readable audit record formatting)
│   ├── auditWriter.ts         (shared dual-audit writer: JSONL + sidecar .txt)
│   ├── llmPrompts.ts          (pure prompt builders for all four LLM methods)
│   ├── prompts.ts
│   └── pipeline.ts
├── test/
│   ├── scoring.test.ts
│   ├── tavily.test.ts         (mocked fetch)
│   ├── llm.test.ts            (mocked fetch)
│   ├── pipeline.test.ts       (mocked tavily + llm)
│   ├── reputability.test.ts   (32 tests)
│   ├── auditFormat.test.ts    (35 tests)
│   └── live.smoke.test.ts     (gated by RUN_LIVE=1)
└── output/                    (gitignored; created at runtime)
    └── <topic-slug>/          (one folder per research run)
        ├── article.md              (the generated article; overwritten on re-run)
        ├── sources.json            (structured SourceRecord[] for the run)
        ├── llm-audit.jsonl         (append-only JSONL; one LlmAuditRecord per LLM call)
        ├── llm-audit.txt           (human-readable sidecar; word-wrapped, labeled sections)
        ├── search-audit.jsonl      (append-only JSONL; TavilyAuditRecord + ReputabilityAuditRecord per call)
        ├── search-audit.txt        (human-readable sidecar; mirrors search-audit.jsonl)
        └── run-<timestamp>.log     (search queries tried + per-retry scores)
```

Workflow docs (process, approvals) will be added as `Week3/PROCESS.md` when DE onboards; not in scope of this design doc.

---

## 12. Dependencies

Package manager: **`npm`**. Runtime: **Node.js 20+** (required for native `fetch` — no `node-fetch` polyfill needed).

Runtime:
- **`@anthropic-ai/sdk`** — official TypeScript SDK for the Messages API. Justification: avoids hand-rolling retries, headers, and schema drift; well-typed.
- *(No Tavily SDK)* — Tavily's REST is tiny; a typed `fetch` wrapper in `tavily.ts` (using Node 20's native `fetch`) is simpler and fully mockable.

Dev:
- **`typescript`** — type checking; `tsc --noEmit` is used in CI and via the `typecheck` script.
- **`tsx`** — runs `.ts` files directly in dev (no build step). Production would be `tsc && node dist/index.js`; for this learning project `tsx src/index.ts` is the documented entry. Justification: zero-config TS execution for Node.
- **`vitest`** — test runner. Justification: fast, ESM-native, Jest-compatible API, ergonomic `vi.mock` for fetch/SDK stubbing.
- **`@types/node`** — for `readline/promises`, `process`, `fs/promises`, and typing `fetch`.

Not needed:
- No `dotenv` — env vars are exported by the user in the shell (unchanged decision).
- No `node-fetch` — Node 20+ ships `fetch` globally.
- No `zod` / validation lib — response shapes are narrow enough for hand-written type guards in `tavily.ts`.

`package.json` skeleton:
```json
{
  "name": "research-agent",
  "type": "module",
  "engines": {
    "node": ">=20"
  },
  "scripts": {
    "start": "tsx src/index.ts",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:live": "RUN_LIVE=1 vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.30.0"
  },
  "devDependencies": {
    "typescript": "^5.5.0",
    "tsx": "^4.19.0",
    "vitest": "^2.1.0",
    "@types/node": "^20.0.0"
  }
}
```

Production build path (documented, not used by default):
```
npx tsc                  # emits dist/
node dist/index.js       # runs the compiled entrypoint
```

A `.nvmrc` containing `20` is committed so contributors using `nvm` pick up the correct version automatically.

---

## 13. Testing strategy

All tests use `vitest`. Mocks are preferentially injected via constructor/factory parameters (fake `fetchImpl`, fake `TavilyClient`/`LlmClient`); `vi.mock(...)` is used only for module-level stubs where injection is not practical (e.g. faking `@anthropic-ai/sdk` when exercising `llm.ts`, or bypassing readline in pipeline tests). No ad-hoc module monkey-patching.

**Prompt injection**: `src/prompts.ts` now exports only `createPrompter()`. Pipeline tests inject a fake `askProceedAnyway` callback directly via `PipelineDeps` — no `vi.mock` needed for the proceed-anyway path. Tests that previously mocked the module-level `askTopic` no longer need to do so because `pipeline.run(deps, topic)` accepts `topic` as an explicit parameter; the topic is passed directly in the test call.

**LLM injection**: Pipeline tests pass a pre-built fake `LlmClient` via `PipelineDeps.llm`. The live smoke test (`test/live-smoke.test.ts`) also uses `PipelineDeps.llm` — it constructs a real `LlmClient` with a fixed `auditLogPath` and passes it directly, bypassing `llmFactory`. `llmFactory` is used only by `index.ts` so the audit-log path can be derived lazily after the topic slug is known.

| File | Coverage |
|---|---|
| `test/scoring.test.ts` | Pure unit tests: `registrableDomain` (www, subdomain, invalid, trailing slash); `score` — unique-domain counting, subdomain grouping, case insensitivity, unparseable URL drop, empty input. |
| `test/reputability.test.ts` | 32 tests. `isBlocklistedDomain` — each domain in `BLOG_DOMAIN_BLOCKLIST` is blocklisted; subdomains of blocklisted domains (e.g. `blog.medium.com`) are caught via registrable-domain grouping; non-blocklisted domains (e.g. `arxiv.org`, `nature.com`) return false; unparseable URLs return false. |
| `test/auditFormat.test.ts` | 35 tests. `wordWrap` — short lines, long lines, embedded newlines, empty string, words longer than wrap width. `formatLlmRecord` — success path (RESPONSE section present), error path (ERROR section, RESPONSE absent), field values in header. `formatTavilyRecord` — search and extract variants, error path. `formatReputabilityRecord` — blocklisted section, classified section, kept section, error field. |
| `test/tavily.test.ts` | `createTavilyClient` called with a fake `fetchImpl`. Asserts correct URL, body, headers. Asserts response mapping for `/search` and `/extract`, including partial-failure case in extract. Also covers the audit wrapper: 7 cases for JSONL writes + 5 new cases for sidecar `.txt` writes — success logging for `search` and `extract`, failure logging (error field populated), no-audit-when-omitted (no file created when `auditLogPath` is absent), sequential calls (two records appended in order), and swallow-and-warn (audit-write failure does not throw; txt write failure also swallowed independently). |
| `test/llm.test.ts` | Use `vi.mock("@anthropic-ai/sdk", ...)` to stub the SDK client. Assert prompt contents for all four public methods. **`classifySources` coverage** (11 tests): assert system prompt contains "reputability classifier"; assert user prompt includes numbered candidate list; assert JSON response is parsed and returned as `ClassifyResult`; assert markdown fence stripping works; assert parse-failure fallback returns all-`other` verdicts and logs a warning. **Sidecar coverage**: point `auditLogPath` at a tmpdir, run calls, read back both `.jsonl` and `.txt` files, assert one record per call in each. |
| `test/pipeline.test.ts` | End-to-end with fully mocked `TavilyClient` and `LlmClient` (injected via `PipelineDeps.llm`). `askProceedAnyway` is injected via `PipelineDeps` — no `vi.mock` needed for that path. `topic` is passed as the second argument to `run(deps, topic)` directly. Scenarios: (a) threshold met on first try, (b) met on retry 2, (c) cap exhausted + user proceeds, (d) cap exhausted + user aborts, (e) all extractions fail. **Reputability-filter describe block** (6 tests): classifySources returns all-reputable; classifySources returns mixed verdicts (non-reputable dropped); classifySources throws (graceful fallback, all candidates kept); blocklisted domains are dropped before classifySources call; ReputabilityAuditRecord is written to `searchAuditLogPath`. `node:fs/promises.mkdir` is mocked. |
| `test/prompts.test.ts` | Tests `createPrompter()` directly — no module-level mock needed. |
| `test/live-smoke.test.ts` | Only runs when `process.env.RUN_LIVE === "1"`. Otherwise the suite is skipped via `describe.skipIf`. Constructs real `TavilyClient` and `LlmClient` instances and passes them via `PipelineDeps.llm` (not `llmFactory`). Passes the fixed topic `"photosynthesis in C4 plants"` directly to `run(deps, topic)`. Asserts a non-empty Markdown article with an H1 heading and a `## Sources` section is produced on disk. Useful as a nightly smoke check; never runs in default CI. |

`slugify` tests live in `test/config.test.ts` (file name unchanged); imports now point at `src/slug.ts`.

Current test count: **134 passing, 1 skipped** (the skipped test is the live smoke test, gated by `RUN_LIVE=1`). Most per-file tests are parameterized `it.each` tables rather than individual cases, which consolidated the count without reducing scenario coverage.

`RUN_LIVE` gating pattern (vitest):
```ts
import { describe, it, expect, vi } from "vitest";

const live = process.env.RUN_LIVE === "1";

describe.skipIf(!live)("end-to-end live", () => {
  it("produces a non-empty article", async () => { /* ... */ });
});

// Per-test equivalent:
// it.skipIf(!live)("end-to-end live", async () => { /* ... */ });
```

---

## 14. Open risks and assumptions

| Risk | Severity | Likelihood | Notes / mitigation |
|---|---|---|---|
| **Tavily rate limits** | Medium | Medium | Free tier is ~1k req/mo. One run = 1 search + up to 3 retries + 1 extract = up to 5 calls. Mitigation: log call counts; document in README; surface rate-limit 429s clearly. |
| **Claude token budget on large papers** | Medium | High | Full arxiv paper extractions can be 50k+ chars. We truncate each extracted doc to 8,000 chars (see `EXTRACT_TEXT_TRUNCATE_CHARS`). Open question: should we instead summarize-then-synthesize (map-reduce)? Proposed: leave truncation for v1; revisit if quality is poor. |
| **Domain-matching edge cases** | Low | Medium | `export.arxiv.org`, `dl.acm.org`, `www.nature.com` — all covered by registrable-domain grouping. Subdomains collapse to their registrable domain automatically. Unparseable URLs are silently dropped. In practice, `search-audit.jsonl` makes this debuggable — inspect it to see exactly which URLs Tavily returned for any run. |
| **Low-quality domains counting toward threshold** | Low | Low | The two-stage reputability filter (blocklist + LLM classifier) now rejects obvious low-quality domains before scoring. Any non-reputable domain that still slips through is the LLM classifier's responsibility; inspect `search-audit.jsonl` (or `search-audit.txt`) to see how each URL was classified. |
| **Blocklist size and static nature** | Low | Medium | The blocklist is small (16 entries) and static. Self-hosted personal blogs on custom domains slip through — the LLM classifier is the second line of defense. Editing `BLOG_DOMAIN_BLOCKLIST` in `src/config.ts` is the only mechanism for adding new entries. |
| **Classifier latency/cost** | Low | High | The classifier adds one LLM call per Tavily search (up to 4 per run including retries), increasing both API cost and wall-clock time. Acceptable for a learning project; worth revisiting before production use. |
| **Classifier outage / graceful degradation** | Low | Low | On classifier failure, the pipeline falls back to unfiltered-but-blocklist-clean results. The `error` field in the reputability audit record lets users spot when degraded mode activated. |
| **Refinement loop producing duplicate queries** | Low | Medium | If Claude returns the same refined query twice, we waste a retry. Mitigation: pass `previousQueries` in the refinement prompt and explicitly instruct "do not repeat." Monitor in practice. |
| **Tavily `/extract` returning low-quality text** (paywalled, JS-heavy) | Medium | Medium | Accept whatever Tavily returns; if 0 docs succeed, abort with clear message. LLM prompt instructs "do not invent." |
| **Anthropic SDK version drift** | Low | Low | Pin `^0.30.0` minor range; `@anthropic-ai/sdk` has a stable Messages API. |
| **Model name stability** | Low | Low | `claude-sonnet-4-6` is current as of 2026-04. If a newer model is preferred, it's a one-line change in `config.ts`. |
| **Output folder collisions** | Low | Medium | Re-running on the same topic reuses `output/<slug>/`. `article.md` and `sources.json` are overwritten intentionally (learning project — latest wins). Run logs are timestamped so prior attempts remain inspectable. |
| **Readline on Windows** | Low | Low | `readline/promises` is cross-platform; Node's readline support is solid. Not a target platform but no known blockers. |
| **Interactive loop has no timeout or session cap** | Low | Low | The loop runs until the user submits a blank topic. A misbehaving LLM or stdin issue could keep the process alive indefinitely. Acceptable for a personal CLI; not production-grade. |

Assumptions made explicit:
- User has Node.js >= 20 installed (native `fetch` available; verified via `node --version`).
- `npm` is available (ships with Node); `npx` is used to run `tsx` without a global install.
- User's network allows outbound HTTPS to `api.tavily.com` and `api.anthropic.com`.
- The user is a developer comfortable with a terminal.

---

## 15. Out of scope

- Caching of search or extract results across runs.
- Parallel or batch topic processing.
- Streaming the article as it's generated (one-shot response is fine for ~500 words).
- Custom Markdown rendering beyond what the LLM produces.
- Plagiarism / originality detection.
- Non-English topics (may work but not tested).
- PDF / DOI direct parsing (we rely on Tavily's `/extract`).
- Telemetry or analytics.
- User-configurable domain blocklist editing at runtime. Editing `BLOG_DOMAIN_BLOCKLIST` in `src/config.ts` is the only mechanism; there is no runtime API or CLI flag for this.
- CI pipeline definition (will be handled separately by DE).
- Publishing the output anywhere other than local disk + stdout.

---

*End of document. QE and SE should treat sections 5–10 as the implementation contract. Any deviation requires a design amendment (new H2 subsection) approved by the owner before code changes.*
