<p align="center">
  <img src="assets/logo.png" width="110" alt="Quarry logo">
</p>

<h1 align="center">Quarry</h1>

<p align="center">
  A search engine for developer documentation, written in TypeScript. It has its
  own crawler, inverted index and BM25 ranking, and does not call an external
  search service.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT licence">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-brightgreen" alt="Node 22.18+">
</p>

## Screenshots

| Home | Search results |
| --- | --- |
| ![Quarry home page](docs/screenshots/home.png) | ![Search results for “fetch api”](docs/screenshots/results.png) |

| Index dashboard | On a phone |
| --- | --- |
| ![Index dashboard: pages per source, vocabulary size, most widespread terms](docs/screenshots/dashboard.png) | ![Quarry home on a phone-width screen](docs/screenshots/home-mobile.png) |

**Demo:** ![Quarry demo: crawling, indexing and searching developer documentation](docs/demo.gif) · [Watch the MP4](docs/demo.mp4)

## What is Quarry?

Quarry is a search engine written in TypeScript. It follows the usual pipeline, **crawl, index, rank, results page**, scoped to developer documentation instead of the whole web. You type a question, and Quarry answers from its index of pages its crawler fetched. If a page was never crawled, it cannot appear. Scores come from the ranking formula described below.

The reference crawl indexes developer documentation from MDN, React, TypeScript and Node.js. Searching *"how do promises work"* returns MDN's Promise reference page at the top. Scores are produced by the BM25 implementation in `src/engine.ts`.

## Why build a search engine?

Because using one and understanding one are different things. Quarry exists to answer, in running code: how does a crawler stay polite and still finish? What does an inverted index actually store? Why does BM25 beat raw term counting? There is no Lucene, no Elasticsearch, no Algolia and no search API underneath. Every layer is in this repository, and the numbers on the dashboard are computed from the index.

## Features

- **Crawler**: breadth-first, deduplicating, removes boilerplate; checks each site's `robots.txt` and enforces per-host politeness delays
- **Inverted index**: every term mapped to its pages and positions, with field weighting (title ×3, headings ×2, body ×1)
- **BM25 ranking**: rarity-weighted, length-normalised scoring
- **Snippets**: cut around the first match, query terms highlighted
- **Search page and results UI**: source filters (MDN / Node.js / TypeScript / React), result counts and query timings, responsive down to phone widths
- **Index dashboard**: pages per source, vocabulary size, most widespread terms
- **JSON API**: `GET /api/search?q=...` and `GET /api/stats`; the web UI uses the same engine
- **Dependencies**: none. Quarry is TypeScript on Node's standard library, so there is nothing to `npm install`

## Quickstart

Requires Node.js 22.18 or newer (the code runs TypeScript directly, which
older Node 22 releases only did behind a flag). There are no packages to
install.

Start with one source, which is enough to search within a few minutes:

```bash
git clone https://github.com/Abhisheklang/quarry.git
cd quarry

node src/crawl.ts Node.js  # crawl one source into data/pages.jsonl (resumable)
node src/build-index.ts    # build data/index.json
node src/server.ts         # serve on http://127.0.0.1:3000
```

The full corpus is the same with `node src/crawl.ts --live` in place of the
one-source crawl. It fetches up to 4,900 pages with a politeness delay
between requests to each host, so allow at least about 15 minutes, and
often longer. The server binds to 127.0.0.1 by default; set `HOST` only if
you mean to expose it beyond this machine.

Then open <http://127.0.0.1:3000>, or query the API:

```bash
curl "http://127.0.0.1:3000/api/search?q=how+do+promises+work"
```

## The corpus

The corpus is a fixed allowlist. The crawler never leaves these prefixes:

| Source | Scope | Cap |
| --- | --- | --- |
| MDN Web Docs | `developer.mozilla.org/en-US/docs/Web` | 3,500 pages |
| Node.js | `nodejs.org/api/` | 200 pages |
| TypeScript | `www.typescriptlang.org/docs/` | 700 pages |
| React | `react.dev/` | 500 pages |

Re-running `node src/crawl.ts --live` resumes: pages already stored are traversed for their links, are not stored twice, and do not count against a source cap again. Live crawling always takes an explicit selection (source names or `--live`); a bare run fetches nothing, and `--dry-run` lists the selected sources without fetching. The index data (`data/`) is generated and intentionally not committed; the screenshots above are from a smaller crawl of the same four sources.

## How Quarry works: crawl, index, rank

1. **Crawl.** Starting from seed pages, the crawler fetches a page, extracts its main text, and follows links inside the allowlist, checking `robots.txt` first and pausing between requests to each host.
2. **Index.** Each page is tokenised and stemmed, and an inverted index is built: for every term, the list of pages containing it and the exact positions. Document lengths and term rarity are recorded for ranking.
3. **Rank.** A query is tokenised the same way; candidate pages are scored with BM25 (term frequency saturated and normalised by document length, weighted by inverse document frequency), with title and heading matches boosted by the field weighting baked into the index.
4. **Present.** The top results get snippets cut around the first match, terms highlighted, and the results are served by a Node server that renders the pages itself.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the index format, the ranking parameters, and the limitations.

## Project structure

```
src/
  text.ts         tokeniser, stemmer, HTML extraction
  crawler.ts      robots-aware crawler (per-host politeness + concurrency)
  crawl.ts        crawl CLI with the frozen source list
  engine.ts       inverted index, BM25 search, snippets, stats
  build-index.ts  index build CLI
  pages-file.ts   shared reader for data/pages.jsonl
  server.ts       web service: search UI, results, API, dashboard
test/             node:test suites for text, crawler, robots, engine, server, the crawl CLI and the index builder
assets/           logo (SVG + PNG) and its generator script (needs Pillow: pip install -r assets/requirements.txt)
docs/             architecture notes, screenshots, demo recording
```

## Tests

```bash
npm test   # node --test, no framework, no install
```

## FAQ

**Does Quarry use Google, Algolia or Elasticsearch under the hood?**
No. There is no search library and no search API anywhere in the stack. The crawler, the inverted index, the BM25 scorer and the results page are all in `src/`, written for this project, running on Node's standard library alone.

**What is BM25?**
A ranking function used by many search engines. A page scores higher when your query terms appear in it often, but with diminishing returns, so repeating a term stops helping. Rare terms count for more than common ones, and long documents are normalised so they do not win just by being long. Quarry's implementation is `search()` in `src/engine.ts`; the dashboard shows the vocabulary and document statistics it works from.

**Can Quarry search my own documentation?**
The shipped corpus is a fixed allowlist (MDN, Node.js, TypeScript, React) defined in `src/crawl.ts`. To search a different territory, change the seed list and caps there, re-run the crawl, and rebuild the index. The engine doesn't care what the pages are about.

**How is the index stored?**
The index is a single file the server holds in memory. The dashboard shows the vocabulary and document statistics it works from.

**Does the crawler respect robots.txt?**
Yes. Every host's `robots.txt` is checked before fetching, and per-host politeness delays are enforced between requests. Pages a site asks crawlers to skip are never fetched, so they can never appear in results.

## Roadmap

- Full Porter stemmer (v1 uses a light suffix stemmer)
- Phrase queries using the stored positions
- Segment-based index format (v1 persists one JSON file)
- Incremental re-crawling on a schedule

## Licence

MIT, see [LICENSE](LICENSE). The documentation pages Quarry crawls and indexes belong to their respective owners and are not redistributed.
