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
  <a href="https://github.com/Abhisheklang/quarry/actions/workflows/ci.yml"><img src="https://github.com/Abhisheklang/quarry/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
</p>

## Screenshots

| Home | Search results |
| --- | --- |
| ![Quarry home page](docs/screenshots/home.png) | ![Search results for “fetch api”](docs/screenshots/results.png) |

| Index dashboard | On a phone |
| --- | --- |
| ![Index dashboard: pages per source, vocabulary size, most widespread terms](docs/screenshots/dashboard.png) | ![Quarry home on a phone-width screen](docs/screenshots/home-mobile.png) |

| Results on a phone | Dashboard on a phone |
| --- | --- |
| ![Search results on a phone-width screen](docs/screenshots/results-mobile.png) | ![Index dashboard on a phone-width screen](docs/screenshots/dashboard-mobile.png) |

**Demo:** ![Quarry demo: crawling, indexing and searching developer documentation](docs/demo.gif)


## What is Quarry?

Quarry is a search engine written in TypeScript. It follows the usual pipeline, **crawl, index, rank, results page**, scoped to developer documentation instead of the whole web. You type a question, and Quarry answers from its index of pages its crawler fetched. If a page was never crawled, it cannot appear. Scores come from the ranking formula described below.

The reference crawl indexes developer documentation from MDN, React, TypeScript and Node.js. On that corpus, searching *"how do promises work"* returns MDN's Promise reference page at the top. A smaller or partial crawl can rank differently. Scores are produced by the BM25 implementation in `src/engine.ts`.

## Why build a search engine?

Because using one and understanding one are different things. Quarry exists to answer, in running code: how does a crawler stay polite and still finish? What does an inverted index actually store? Why does BM25 beat raw term counting? There is no Lucene, no Elasticsearch, no Algolia and no search API underneath. Every layer is in this repository, and the numbers on the dashboard are computed from the index.

## Features

- **Crawler**: breadth-first and deduplicating; checks each site's `robots.txt`, stays inside a fixed allowlist, and spaces request starts to each host, redirect hops and retries included
- **Inverted index**: every term mapped to its pages with per-field term frequencies and real body positions. Title matches weigh 3 times body matches and h1/h2 heading matches 2 times; heading text is not counted again as body text, so those are the effective weights (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md))
- **BM25F ranking**: rarity-weighted, length-normalised scoring per field. Unquoted queries are OR queries with a coordination factor, so matching more query terms ranks higher, and exact-phrase or close-proximity matches get a bonus. A quoted phrase must appear as written, and `-term` or `not term` excludes pages containing that term
- **Snippets**: anchored on the exact phrase when it occurs, otherwise on the densest cluster of matches, with matched words highlighted by token offset, including symbol terms such as `C++` and `C#`
- **Search page and results UI**: source filters (MDN / Node.js / TypeScript / React), result counts and query timings, layouts for phone, tablet and desktop widths, light and dark colour schemes
- **Index dashboard**: pages per source, vocabulary size, most widespread terms, index size and build time
- **JSON API**: `GET /api/search?q=...` and `GET /api/stats`, documented in the running server at `/api`; the web UI uses the same engine
- **Dependencies**: none at runtime. Quarry runs on Node's standard library, so there is nothing to `npm install` to crawl, index or serve. Typechecking uses pinned dev tooling (TypeScript and Node types), and the logo generator needs Pillow

Quarry tokenises Unicode text, so scripts such as Chinese, Japanese, Korean, Arabic, Hebrew, Greek, Cyrillic and Hindi are searchable; Chinese and Japanese text also indexes adjacent character pairs. Accents are folded, so an accented word matches its plain spelling, and camelCase identifiers are split, so `use effect` matches `useEffect`.

## Quickstart

Requires Node.js 22.18 or newer (the code runs TypeScript directly, which
older Node 22 releases only did behind a flag). There are no runtime packages
to install.

Start with one source, which is enough to search after that source finishes
crawling. How long that takes depends on the source and the network:

```bash
git clone https://github.com/Abhisheklang/quarry.git
cd quarry

node src/crawl.ts Node.js  # crawl one source into data/pages.jsonl (resumable)
node src/build-index.ts    # build data/index.json
node src/server.ts         # serve on http://127.0.0.1:3000
```

The full corpus is the same with `node src/crawl.ts --live` in place of the
one-source crawl. The caps below allow up to 4,900 new-page HTTP requests
in total, so the stored page count is at most that and usually lower:
redirect hops and retries spend the same budget as the page they lead to.
`robots.txt` fetches and resume traversal of already-stored pages make
further requests under their own bounds.
Request starts to each host are spaced by a politeness delay, so a full
crawl takes a while; allow at least about 15 minutes, and often longer.

Then open <http://127.0.0.1:3000>, or query the API:

```bash
curl "http://127.0.0.1:3000/api/search?q=how+do+promises+work"
```

## Server configuration

The server reads three environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | TCP port, decimal digits only, 0-65535. `0` picks an ephemeral port |
| `HOST` | `127.0.0.1` | Bind address. The default serves this machine only |
| `QUARRY_INDEX` | `data/index.json` | Path to the built index. An empty value falls back to the default |

The index and static assets load once at startup, so rebuilding the index or
replacing an asset needs a server restart to take effect.

There is no authentication. On the default loopback bind, requests with a
non-loopback `Host` header are rejected, which blocks DNS-rebinding reads of
the local server. Other websites can still trigger GET searches at it, but
cannot read the responses cross-origin, and the rate limit bounds the cost. Setting `HOST` beyond loopback exposes the search,
dashboard and API to that network over plain HTTP with no TLS; put a TLS
reverse proxy with its own access control in front if you do that.

Dynamic routes (search, dashboard and the API) share a limit of 60 requests
per minute per IP address; asset files and `GET /health` are exempt. A 429
response carries `Retry-After` and `RateLimit-*` headers. Behind a reverse
proxy, visitors share the proxy address and therefore one limit bucket
unless the proxy rate-limits first. Search is synchronous in the server
process, so one expensive query delays other requests; the query length,
page and offset caps plus the rate limit bound that cost.

## API

`GET /api` in the running server documents the endpoints. In short:

- `GET /api/search?q=...` with optional `source` (must be a source in the
  index), `limit` (integer 1-50, default 10) and `offset` (integer
  0-100000, default 0). `q` is required and capped at 256 characters.
  Invalid, duplicated or out-of-range parameters return 400 with a JSON
  error. The response echoes the effective `query`, `source`, `limit` and
  `offset` and `nextOffset` (null on the last page) beside `total`,
  `timeMs` and `results`.
- `GET /api/stats` returns index statistics as JSON.
- `GET /health` returns `{"ok":true}`.

There is no CORS support, so cross-origin browser calls fail and `OPTIONS`
returns 405. Use the API from the same origin or from a non-browser client.
Snippets in API results are raw text with `**matched**` markers: escape them
before putting them into HTML, and check result URL schemes before using
them as links.

## The corpus

The corpus is a fixed allowlist. Seeds, links and redirect targets are
checked against these prefixes by parsed origin and decoded path segments,
so encoded separators such as `%2f` cannot smuggle a path outside the tree:

| Source | Scope | Cap (new-page requests) |
| --- | --- | --- |
| MDN Web Docs | `developer.mozilla.org/en-US/docs/Web` | 3,500 |
| Node.js | `nodejs.org/api/` | 200 |
| TypeScript | `www.typescriptlang.org/docs/` | 700 |
| React | `react.dev/` | 500 |

Re-running `node src/crawl.ts --live` resumes: pages already stored are traversed for their links, are not stored twice, and do not spend the new-page request budget again; traversing them still makes requests, bounded separately by the number of stored pages. Live crawling always takes an explicit selection (source names or `--live`); a bare run fetches nothing, and `--dry-run` lists the selected sources without fetching. The index data (`data/`) is generated and intentionally not committed; the screenshots above are from a smaller crawl of the same four sources.

## How Quarry works: crawl, index, rank

1. **Crawl.** Starting from seed pages inside the allowlist, the crawler fetches a page, extracts its main text, and follows links inside the allowlist. `robots.txt` is checked first: its fetch follows redirects manually and only within the same origin, so a redirect cannot send the crawler to another host or make foreign rules govern. Request starts to a host are spaced, including redirect hops and retries, and a `Crawl-delay` or a 429/503 `Retry-After` slows the crawl further, each honoured up to a 60-second cap so a hostile or broken value cannot stall the crawl.
2. **Index.** Each page is tokenised and stemmed, and an inverted index is built: for every term, the list of pages containing it, with title, heading and body term frequencies kept apart and real body positions stored as surface token ordinals (stopwords included). Field lengths and term rarity are recorded for ranking.
3. **Rank.** A query is tokenised the same way; candidate pages are scored with BM25F (per-field term frequency saturated and normalised by that field's length, weighted by inverse document frequency, title x3 and headings x2). Unquoted scoring sums over query terms (OR semantics) with a coordination factor for matching more terms, plus exact-phrase and proximity bonuses from the stored positions. Quoted phrases must appear as written; `-term` and `not term` exclude pages.
4. **Present.** The top results get snippets anchored on the exact phrase or the densest match cluster, terms highlighted, and the results are served by a Node server that renders the pages itself.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the index format, the ranking parameters, the server behaviour, and the limitations.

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
test/             node:test suites: text, crawler, robots, engine, server,
                  crawl CLI, pages file and index builder
assets/           logo (SVG + PNG) and its generator script (needs Pillow: pip install -r assets/requirements.txt)
docs/             architecture notes, screenshots, demo recording (GIF and MP4)
```

## Tests

```bash
npm test           # node --test, no framework, no install needed
npm ci --ignore-scripts   # one-time: pinned typecheck tooling only
npm run typecheck  # tsc --noEmit, strict, erasable syntax only
```

CI runs the typecheck, a high-severity audit of the dev tooling and the
tests on Node 22.18.0 (the stated floor) and Node 24, on Ubuntu, Windows
and macOS.

## FAQ

**Does Quarry use Google, Algolia or Elasticsearch under the hood?**
No. There is no search library and no search API anywhere in the stack. The crawler, the inverted index, the BM25 scorer and the results page are all in `src/`, written for this project, running on Node's standard library alone.

**What is BM25?**
A ranking function used by many search engines. A page scores higher when your query terms appear in it often, but with diminishing returns, so each extra repetition helps less than the one before. Rare terms count for more than common ones, and long documents are normalised so they do not win just by being long. Quarry's implementation is `search()` in `src/engine.ts`; the dashboard shows the vocabulary and document statistics it works from.

**Can Quarry search my own documentation?**
The shipped corpus is a fixed allowlist (MDN, Node.js, TypeScript, React) defined in `src/crawl.ts`. To search a different territory, change the seed list and caps there, re-run the crawl, and rebuild the index. The engine does not care what the pages are about, within its Unicode tokenising scope.

**How is the index stored?**
The index is a single JSON file the server loads into memory at startup. The dashboard shows the vocabulary and document statistics it works from.

**Does the crawler respect robots.txt?**
Yes. Each origin's `robots.txt` is fetched once, following redirects manually and only within the same origin; a cross-origin or downgrade redirect is treated as unreachable, and the origin is not crawled. Rules are checked before every page fetch and every redirect hop, `Crawl-delay` is honoured up to 60 seconds, and per-host politeness delays space request starts. Pages a site asks crawlers to skip are never fetched, so they can never appear in results. Meta robots tags in page HTML are not read.

## Roadmap

- Full Porter stemmer (v1 uses a light suffix stemmer)
- Segment-based index format (v1 persists one JSON file)
- Incremental re-crawling on a schedule

## Licence

MIT, see [LICENSE](LICENSE). The documentation pages Quarry crawls and indexes belong to their respective owners and are not redistributed.
