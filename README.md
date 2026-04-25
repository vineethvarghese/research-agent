# Research Agent (Week 3)

## Overview

A command-line TypeScript agent that turns a research topic into a short, source-grounded Markdown article. Given a topic, it filters Tavily search results through a two-stage reputability check (fast blocklist of known blog/social platforms, then an LLM classifier that labels each surviving URL as reputable/blog/news/other and drops non-reputable ones), scores the reputable survivors by counting distinct source domains, automatically refines weak queries via Claude when fewer than 6 unique reputable domains appear, extracts full text from matched sources, and writes a roughly 500-word Markdown article with inline citations. See [DESIGN.md](DESIGN.md) for the full architecture, sequence diagrams, and module contracts.

## Prerequisites

- Node.js 20+ (native `fetch` required — no polyfill)
- npm
- A Tavily API key — [tavily.com](https://tavily.com)
- An Anthropic API key — [console.anthropic.com](https://console.anthropic.com)

## Setup

```bash
cd Week3
npm install
export TAVILY_API_KEY="tvly-..."
export ANTHROPIC_API_KEY="sk-ant-..."
```

Keys are read from shell environment variables. There is no `.env` file support.

## Running

```bash
npm start
```

The agent boots once and then runs an interactive loop, prompting for a topic after each article. Submit a blank line to exit cleanly. Type `/clear` at the topic prompt to delete all generated output (after a `[y/N]` confirmation). An error on one topic (API failure, extraction failure, or a "N" at the proceed-anyway prompt) does not kill the session — the agent prints a message and asks for the next topic.

```
Research Agent (Week 3)
-----------------------
Topic (blank to quit) > photosynthesis in C4 plants

Crafting search query...
Searching with: "C4 photosynthesis carbon fixation mechanisms plants"

Reputability filter: 1 blocklisted, 5 classified reputable, 5 kept.
Scoring results (distinct reputable source domains):
  arxiv.org  : 2 URLs
  nature.com : 1 URL
Total: 2 distinct domains (threshold 6). Score below threshold.

Refining query (retry 1/3)...
...
Reputability filter: 0 blocklisted, 8 classified reputable, 8 kept.
Total: 6 distinct domains (threshold 6). Threshold met.

Extracting text from matched URLs...
Writing article...
Article saved to: output/photosynthesis-in-c4-plants/article.md

Topic (blank to quit) > CRISPR gene editing in plants

Crafting search query...
...
Article saved to: output/crispr-gene-editing-in-plants/article.md

Topic (blank to quit) > 
$
```

The full article is also echoed to stdout at the end of each run.

## Output

Each run writes to a per-topic folder named after a slug of the topic. Running on a new topic creates a new subfolder without touching previous ones.

```
output/
  <topic-slug>/
    article.md              # the generated ~500-word Markdown article (includes inline [1], [2] citations)
    sources.json            # metadata for each matched source (url, title, site, points)
    llm-audit.jsonl         # one JSON line per LLM call (for reproducibility)
    llm-audit.txt           # human-readable formatted log of every LLM call
    search-audit.jsonl      # one JSON line per Tavily search/extract call + reputability decisions
    search-audit.txt        # human-readable formatted log of every Tavily call + reputability decisions
    run-<timestamp>.log     # queries tried + final score for this run
```

The generated article includes inline `[1]`, `[2]` citations referencing the numbered sources list at the end.

The `.txt` files mirror the content of their `.jsonl` counterparts in a word-wrapped, labeled-section layout intended for human spot-checking; the `.jsonl` files remain the machine-readable source of truth.

`search-audit.jsonl` is useful for diagnosing when the agent returns no article (e.g., when Tavily returns too few distinct domains). The `.txt` sidecars are easier to read for spot-checking prompts and responses.

Re-running on the same topic overwrites `article.md` and `sources.json` but appends a new `run-<timestamp>.log` alongside any existing ones.

## Scoring rules

Before scoring, results are filtered through a two-stage reputability check:

1. **Fast blocklist** — URLs whose registrable domain matches a known blog or social platform (e.g. `medium.com`, `reddit.com`) are dropped immediately.
2. **LLM classifier** — surviving URLs are sent to Claude, which labels each as `reputable`, `blog`, `news`, or `other`. Only `reputable` URLs proceed to scoring.

The threshold is **6 distinct reputable source domains** (configurable via `MIN_POINTS` in `src/config.ts` — currently set to 6 after the reputability filter was added; the older pre-filter default was 3). If a search returns fewer than 6 unique reputable domains, the agent asks Claude for a refined query and retries — up to 3 times. After exhausting retries, it prompts whether to proceed with the weak results or abort. If scoring fails repeatedly, inspect `search-audit.jsonl` (or the more readable `search-audit.txt`) to see which domains Tavily returned and how they were classified.

## Development

```bash
npm test               # run 141 unit tests (live smoke skipped by default)
npm run test:watch     # re-run tests on file change
npm run test:live      # sets RUN_LIVE=1; calls real Tavily + Anthropic APIs
npm run typecheck      # tsc --noEmit
npm run clean          # delete the entire output/ directory after a [y/N] confirm
npm run clean -- <slug># delete a single topic folder (output/<slug>/) without confirmation
```

The live smoke test (`test/live-smoke.test.ts`) is skipped unless `RUN_LIVE=1` is set and both API keys are present in the environment.

## Project layout

```
src/
  index.ts         — CLI entrypoint; owns the interactive loop and the single Prompter instance; calls pipeline.run(deps, topic) per iteration; writes output files
  config.ts        — env-var loading, constants; includes BLOG_DOMAIN_BLOCKLIST (no longer owns slugify)
  slug.ts          — slugify helper and MAX_SLUG_LENGTH constant, used to derive per-topic output folder names
  types.ts         — shared TypeScript interfaces (no runtime code)
  tavily.ts        — typed fetch wrapper for Tavily /search and /extract; writes search-audit.txt sidecar
  llm.ts           — Anthropic SDK wrapper; craftInitialQuery, refineQuery, writeArticle, classifySources + audit log; writes llm-audit.txt sidecar
  scoring.ts       — counts distinct registrable domains across all returned URLs
  reputability.ts  — fast blocklist check: isBlocklistedDomain(url)
  auditFormat.ts   — human-readable formatting for LLM, Tavily, and reputability audit records
  auditWriter.ts   — shared dual-audit writer (JSONL + sidecar `.txt`)
  llmPrompts.ts    — pure functions producing LLM system/user prompts
  prompts.ts       — createPrompter() factory returning a Prompter with askTopic, askProceedAnyway, confirm, close
  pipeline.ts      — orchestrator; run(deps, topic) takes topic as explicit param; applies reputability filter before scoring, wires all modules, manages retry loop
  clean.ts         — standalone tsx script for `npm run clean`; lists topic folders, confirms, and deletes the output/ directory
```

- [`src/index.ts`](src/index.ts)
- [`src/config.ts`](src/config.ts)
- [`src/slug.ts`](src/slug.ts)
- [`src/types.ts`](src/types.ts)
- [`src/tavily.ts`](src/tavily.ts)
- [`src/llm.ts`](src/llm.ts) — imports prompts from `llmPrompts.ts`; uses `createDualAuditWriter` from `auditWriter.ts`
- [`src/scoring.ts`](src/scoring.ts)
- [`src/reputability.ts`](src/reputability.ts)
- [`src/auditFormat.ts`](src/auditFormat.ts)
- [`src/auditWriter.ts`](src/auditWriter.ts)
- [`src/llmPrompts.ts`](src/llmPrompts.ts)
- [`src/prompts.ts`](src/prompts.ts)
- [`src/pipeline.ts`](src/pipeline.ts)

## Further reading

[DESIGN.md](DESIGN.md) — full architecture, sequence diagrams, module contracts, error handling table, and configuration reference.
