# Quarry: architecture notes

How the engine is put together, the decisions behind it, and the limitations
stated plainly. Everything here describes the code in `src/` as shipped.

## Pipeline

```
seeds ──► crawler ──► data/pages.jsonl ──► indexer ──► data/index.json ──► server
             │                                                    │
       robots.txt + politeness                          BM25 search + snippets
```

## The crawler (`src/crawler.ts`)

- **Breadth-first** from each source's seed, following only links inside the
  source's allowlisted prefix. The seed itself, every link and every
  redirect target are checked by parsed origin and decoded path segments,
  so encoded separators (`%2f`, `%5c`, `%2e%2e%2f`, double-encoded forms)
  cannot pass the prefix test and then be decoded by the origin into a path
  outside the tree. Asset URLs (images, PDFs, archives, code) are skipped
  by extension.
- **Robots**: each origin's `robots.txt` is fetched once and parsed in this
  project. The fetch follows redirects manually, at most a few hops, and
  only within the same origin; a cross-origin or scheme-downgrade redirect
  is treated as an unreachable file (the origin is not crawled), never as
  permission to fetch another host or to obey foreign rules. A group naming
  `QuarryBot` governs on its own when one exists; the `*` group applies
  only when no group names our agent. Rules match the path and query with
  RFC 9309 wildcards, percent-encoded octets are normalised before
  comparison, and the longest matching rule wins (an `Allow` wins a tie).
  A missing file or a 4xx response means no restrictions; a 5xx response
  or an unreachable file means the origin is not crawled at all. An
  oversized file is parsed from its first 512 KB instead of ignored.
  `Crawl-delay` for the governing group raises the per-host delay,
  honoured up to a 60-second cap.
  Meta robots tags in page HTML are not read.
- **Politeness**: request *starts* to a host are spaced by a minimum delay
  (200 ms default, more when `Crawl-delay` asks) across all workers,
  including redirect hops and the network-error retry; the seed fetch is
  also spaced from the `robots.txt` request. A 429 or 503 response pauses
  the source for its `Retry-After`, honoured up to a 60-second cap.
  Per-host concurrency is 2. The crawler identifies itself as
  `QuarryBot/1.0`. A source cap (`maxPages`) is a request budget for
  pages not already stored: every redirect hop and retry spends it, so
  stored pages never exceed the cap and are usually fewer. Traversing
  already-stored pages on a resumed crawl has its own bounded budget
  sized by the stored page count, and `robots.txt` fetches sit outside
  both.
- **Extraction** (`src/text.ts`): the `<main>` element is preferred when a
  page has one (documentation sites do), falling back to a `role="main"`
  landmark, then `<article>`, then the whole document; scripts, styles,
  SVGs, nav, header, footer and aside blocks, the equivalent ARIA landmark
  roles (`navigation`, `banner`, `contentinfo`, `complementary`) and
  comments are stripped from the indexed text. Links are collected from
  the whole body, navigation included, because they are how the crawler
  discovers the rest of a documentation tree. Pages under 200 characters of extracted
  text are treated as stubs: they are not stored, but their links are still
  traversed so a low-text hub cannot truncate the crawl.
- **Storage**: pages are appended to `data/pages.jsonl` as they are fetched,
  so an interrupted crawl keeps its progress; a re-run traverses pages it
  already has for their links, without storing them again or counting them
  against the source cap a second time. The index build writes to a
  temporary file and renames it over `data/index.json`, so a failed build
  does not destroy the previous index.
- **Two extraction lessons baked in**: `href` attributes may be unquoted
  (Node.js docs): the link pattern accepts quoted and unquoted forms; and
  relative links resolve against the page's *final* URL after redirects,
  in its raw directory form. Normalisation strips a directory's
  trailing slash for dedupe, so the slash is restored for resolution
  (`linkBase` in `src/crawler.ts`), because resolving `assert.html`
  against a normalised `.../api` (no trailing slash) silently leaves
  the docs tree.
- **Boilerplate cut**: at index time, template footer blocks that ride
  inside `<main>` (MDN's "Help improve MDN" panel) are cut when their
  marker appears in the latter half of a page.

## The index (`src/engine.ts`)

- **Tokenising**: Unicode letters and numbers form tokens. Accents are
  folded (so an accented word matches its plain spelling), including
  letters NFD does not decompose (æ, œ, ß, ø and friends fold by hand),
  then lowercase, keep single letters such as the C and R languages, drop
  a 91-word English stopword list, then a light suffix stemmer (plurals,
  `-ing`, `-ed`, `-ly`, silent final `-e`, doubled-consonant collapse)
  for plain Latin words. The stemmer's job is *consistency*: `promise`,
  `promises` and `promising` all become `promis` on both the document
  side and the query side. Non-Latin scripts are searchable: Chinese and
  Japanese characters index singly and as adjacent pairs, since those
  scripts write without spaces. CamelCase and snake_case identifiers
  index their exact form and their parts, so `use effect` matches
  `useEffect` and the exact name still matches itself.
- **Field weighting (BM25F)**: title, h1/h2 heading and body term
  frequencies are stored apart and combined before saturation with
  weights title x3, heading x2, body x1, each field length-normalised
  against its own average. Heading text is not counted again as body
  text and a heading repeating the title is not counted twice, so the
  stated weights are the effective weights. h3-h6 terms get body weight.
- **Postings**: version 2 entries are
  `term → [[docId, titleTf, headingTf, bodyTf, [bodyPositions…]], …]`.
  Body positions are surface token ordinals in the stored text, stopwords
  included, so phrase and proximity checks see real adjacencies and real
  gaps. Search still reads version 1 entries (`[docId, [positions…]]`
  over the old repeated stream) so an older index keeps answering until
  it is rebuilt, without the field, phrase or proximity signals.
- **Persistence**: one JSON file (`data/index.json`) holding the documents
  (URL, source, title, full text for snippets) and the postings map. Simple
  and inspectable; a segment/binary format is the known next step when the
  corpus outgrows comfortable memory.

## Ranking: BM25F

For each query term *t* in document *d*, the per-field frequencies are
length-normalised field by field and combined with the field weights
into one `tf`, then saturated:

```
idf(t)      = ln( 1 + (N − df + 0.5) / (df + 0.5) )
score(d, t) = idf(t) · tf · (k1 + 1) / ( tf + k1 )
```

with `k1 = 1.2`, `b = 0.75` (the standard defaults) inside each field's
normalisation. Document scores sum over deduplicated query terms: OR
semantics, then a coordination factor (matching every term scores the
full sum, matching half scores three quarters of it) so a page matching
every term beats a page repeating one rare term. When every term
matches, an exact phrase in order adds half the summed idf and terms
close together add a fifth of it, using the stored body positions and
the query's own token gaps. A quoted phrase must appear as written, and
`-term` or `not term` excludes pages containing that term, so
`promise not rejected` drops rejected pages. Properties worth knowing:

- Rare terms dominate: a term appearing in 3 pages carries far more signal
  than one appearing in 3,000.
- Term frequency saturates: the 30th mention of a word adds far less than
  the 10th, so repeating one term has diminishing value. It does not make
  stuffing useless in general: distinct terms and title or heading
  placement still pay.
- Length normalisation keeps long reference pages from winning purely by
  containing more words, and per-field lengths mean a long title cannot
  penalise the body.

## Snippets

An exact phrase occurrence anchors the snippet when one exists; otherwise
the densest cluster of query-term matches in the stored text anchors a
~210-character window, so a navigation list at the top of a page does not
become the snippet. Matched words are wrapped in `**…**` by the engine at token offsets and
rendered as `<mark>` by the server after HTML-escaping, so document markup
cannot inject HTML through a snippet and a substring inside a longer word
is never marked. Matching is stem-based, so a highlight can land on a
longer word sharing the stem. Symbol terms such as `C++` and `C#`
(indexed as `cpp` and `csharp`) highlight like any other term. Other consumers of the
JSON API must escape snippet text before HTML insertion and must not treat
result URLs as safe hrefs without checking the scheme.

## The server (`src/server.ts`)

- **Routes**: `/` (home), `/search` (HTML results), `/dashboard` (index
  statistics), `/api` (API documentation page), `/api/search` and
  `/api/stats` (JSON), `/health`, and static files under `/assets/`
  (logo, favicon, stylesheet, script). Only GET and HEAD are served;
  anything else is a 405. Trailing-slash and percent-encoded spellings of
  known routes redirect to the canonical path, and a past-end results page
  redirects to the canonical last page.
- **Configuration**: `PORT` (default 3000, decimal digits only, 0 means
  ephemeral), `HOST` (default `127.0.0.1`) and `QUARRY_INDEX` (default
  `data/index.json`; empty falls back to the default). The index shape is
  validated at startup, including document, posting and source element
  shapes, so a malformed index fails with a rebuild message instead of
  per-request errors. The index and assets load once at startup;
  rebuilding or replacing them needs a restart. Missing asset files warn
  at startup.
- **Exposure**: there is no authentication, cookie or session, and no
  state-changing route. On the default loopback bind, only loopback
  `Host` headers are accepted, which blocks DNS-rebinding reads. Cross-site
  pages can still trigger GET searches but cannot read responses, and the
  rate limit bounds that cost. Binding
  beyond loopback exposes search, dashboard and API over plain HTTP with
  no TLS or HSTS; that deployment needs a TLS reverse proxy with access
  control in front. Error logs record the request path without the query
  string, so search terms stay out of logs.
- **Limits**: dynamic routes (HTML search included, since it runs the same
  synchronous engine) share 60 requests per minute per IP; assets and
  `/health` are exempt. 429 responses carry `Retry-After` and
  `RateLimit-*` headers. The bucket map is capped and swept, so rotating
  addresses cannot grow it without bound. Behind a reverse proxy all
  visitors share the proxy address and one bucket. Query length (256
  characters), page, `limit` (1-50) and `offset` (0-100000) are capped,
  and invalid or duplicated parameters are 400 errors, in the API and the
  HTML route alike. Search runs synchronously in the server process, so
  one expensive query delays other requests; the caps and the rate limit
  bound that cost, and a worker or cache is the next step if the server is
  ever exposed beyond loopback.
- **API contract**: `/api/search` requires `q`, validates `source` against
  the index, and echoes the effective `query`, `source`, `limit`,
  `offset` and `nextOffset`. There is no CORS support and `OPTIONS` is a 405, so the API is
  for same-origin or non-browser clients.
- **Headers and caching**: every response carries a CSP with no
  `'unsafe-inline'` (the stylesheet and script are same-origin files, and
  dynamic widths and delays are CSS classes), `nosniff`, a same-origin
  referrer policy, frame denial, a permissions policy and cross-origin
  opener/resource policies. Asset files get a sandbox CSP so direct
  navigation to the SVG cannot script in this origin. HTML and API
  responses are `no-store`; assets revalidate with ETags. Compressible
  responses use gzip when the client accepts it.
- **UI**: server-rendered pages with custom controls only (source and
  pager chips, a custom clear button; no native select or date/time
  pickers). Layouts cover phone, tablet and desktop widths, including a
  two-row results topbar at phone widths. Colour pairs meet WCAG AA
  contrast in light and dark schemes, touch targets are at least 44 px,
  and reduced-motion preferences are honoured. Result links carry the
  matched section fragment when the index has one; unsafe or credentialed
  result URLs render as plain text, not links.

## Limitations, stated plainly

- **Corpus scope**: four documentation sources, each with a stored-page cap
  in the crawl configuration. Quarry is not, and does not claim to be, a
  web-scale engine.
- **No link-graph ranking**: there is no PageRank analogue; ranking is
  content-only (BM25F with coordination, phrase and proximity signals).
- **Language scope**: tokenising is Unicode-wide, but the stopword list
  and stemmer are English; other languages search by exact folded terms,
  and the light stemmer merges only the commonest inflections. A full
  Porter stemmer would merge more (and occasionally over-merge).
- **Extraction ceiling**: HTML handling is pattern-based, not a DOM parser,
  so unusual markup can lose or leak text at the edges.
- **Single-file index**: the whole index loads into memory at boot, and
  search is synchronous in the server process. Fine at this corpus size;
  both are the first things that change at 10-100x scale or wider exposure.
- **No authentication or TLS in the server itself**: loopback by default,
  with a Host allowlist; anything wider needs a proxy in front.
- **Freshness**: re-crawling is manual (re-run the crawl); there is no
  change detection yet, so a re-crawl re-fetches pages it already has for
  traversal even though it never stores duplicates, and the server needs a
  restart to pick up a rebuilt index.
