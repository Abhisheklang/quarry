// The Quarry engine: inverted index with positions + BM25 ranking +
// snippet generation. Written for this project, with no search libraries.
import { tokenize, type PageSection } from "./text.ts";
import type { CrawledPage } from "./crawler.ts";

export interface IndexedDoc {
  url: string;
  source: string;
  title: string;
  text: string;
  len: number; // token count of the indexed stream
  // Headed sections with fragment ids, when the crawl captured them.
  // Absent on indexes built before sections existed; those results
  // link to the top of the page until the source is recrawled.
  sections?: PageSection[];
}

export interface Index {
  version: number;
  builtAt: string;
  docs: IndexedDoc[];
  // term -> list of [docId, positions[]]
  postings: Record<string, [number, number[]][]>;
  avgLen: number;
  sources: Record<string, number>; // source name -> doc count
}

const K1 = 1.2;
const B = 0.75;

// Boilerplate cut, applied at index time: documentation templates append
// community/footer blocks inside <main> (MDN's "Help improve MDN" panel is
// the big one: it put "contributor" in 98% of pages). A marker only cuts
// when it appears in the latter half of the page, so a page genuinely about
// contributing is not truncated.
const BOILERPLATE_MARKERS = [
  "help improve mdn",
  "was this page helpful",
  "this page was last modified",
];

export function stripBoilerplate(text: string): string {
  const lower = text.toLowerCase();
  let cut = text.length;
  for (const marker of BOILERPLATE_MARKERS) {
    const at = lower.indexOf(marker);
    if (at > text.length * 0.5 && at < cut) cut = at;
  }
  return text.slice(0, cut).trimEnd();
}

export function buildIndex(pages: CrawledPage[]): Index {
  const docs: IndexedDoc[] = [];
  // A Map, not a plain object: documentation text contains terms like
  // "constructor" and "__proto__" that collide with Object.prototype.
  const postingsMap = new Map<string, [number, number[]][]>();
  const sources: Record<string, number> = {};
  let totalLen = 0;

  pages.forEach((page, docId) => {
    const text = stripBoilerplate(page.text);
    // Field weighting by repetition: title tokens count three times,
    // heading tokens twice, body tokens once. Crude, effective, and easy
    // to explain: a match where it matters most wins.
    const cleanTitle = page.title.replace(/\s*[|\-–—]\s*(MDN|React|Node\.js|TypeScript).*$/i, "");
    const stream = [
      ...tokenize(cleanTitle),
      ...tokenize(cleanTitle),
      ...tokenize(cleanTitle),
      ...tokenize(page.headings),
      ...tokenize(page.headings),
      ...tokenize(text),
    ];

    const positions = new Map<string, number[]>();
    stream.forEach((term, i) => {
      const arr = positions.get(term);
      if (arr) arr.push(i);
      else positions.set(term, [i]);
    });
    for (const [term, pos] of positions) {
      const arr = postingsMap.get(term);
      if (arr) arr.push([docId, pos]);
      else postingsMap.set(term, [[docId, pos]]);
    }
    // Boilerplate stripping only cuts the tail, so section offsets
    // stay valid; drop sections that fell into the cut part.
    const sections = (page.sections ?? [])
      .filter((sec) => sec.offset <= text.length)
      .sort((a, b) => a.offset - b.offset);
    docs.push({
      url: page.url,
      source: page.source,
      title: page.title,
      text,
      len: stream.length,
      ...(sections.length ? { sections } : {}),
    });
    sources[page.source] = (sources[page.source] ?? 0) + 1;
    totalLen += stream.length;
  });

  return {
    version: 1,
    builtAt: new Date().toISOString(),
    docs,
    postings: Object.fromEntries(postingsMap),
    avgLen: docs.length ? totalLen / docs.length : 0,
    sources,
  };
}

export interface Result {
  url: string;
  source: string;
  title: string;
  score: number;
  snippet: string;
  // The headed section the matched text sits in, when known. The url
  // already carries its fragment, so following the link lands there.
  section?: { id: string; heading: string };
}

export interface SearchOutcome {
  total: number;
  timeMs: number;
  results: Result[];
}

// Length-preserving fold for snippet matching: accents are stripped and
// case is lowered one character at a time, so an index into the folded
// copy is the same index in the original text (cafe matches the accented
// spelling in a page, and the highlight wraps the original word).
function foldForSearch(text: string): string {
  if (!/[^\x00-\x7F]/.test(text)) return text.toLowerCase();
  let out = "";
  for (const ch of text) {
    const folded = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    out += folded.length === ch.length ? folded : ch.toLowerCase();
  }
  return out;
}

function makeSnippet(doc: IndexedDoc, queryTerms: string[], query: string): { snippet: string; anchor: number } {
  // Terms are tried longest first in one combined pattern, so overlapping
  // terms (java inside javascript) match once as the longest word and the
  // highlight markers can never nest.
  const ordered = [...queryTerms].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`[a-z0-9]*(?:${ordered.join("|")})[a-z0-9]*`, "gi");
  // Fast native fold for finding the anchor in a long page. Accents before
  // the match can shift this index by a few characters, which only moves
  // the snippet window slightly; highlighting below re-folds the short
  // snippet exactly, character by character.
  const folded = doc.text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  // Exact-phrase anchor: a pasted error code or message should land on
  // its own entry, not on the contents list that repeats it among
  // hundreds of similar names. Occurrences are scored by the ordinary
  // prose around them; the list entry is surrounded by more codes,
  // the real entry by its explanation.
  const phrase = foldForSearch(query).trim().replace(/[^a-z0-9]+/g, " ").trim();
  if (phrase.length >= 4) {
    const phrasePattern = new RegExp(
      "(?<![a-z0-9])" +
        phrase.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^a-z0-9]+") +
        "(?![a-z0-9])",
      "g",
    );
    let bestAt = -1;
    let bestProse = -1;
    for (const m of folded.matchAll(phrasePattern)) {
      if (m.index === undefined) continue;
      const around = doc.text.slice(m.index, m.index + 240);
      const prose = (around.match(/\b[a-z]{3,}\b/g) ?? []).length;
      if (prose > bestProse) { bestProse = prose; bestAt = m.index; }
    }
    if (bestAt >= 0) return snippetAround(doc, pattern, bestAt);
  }
  // Anchor on the densest cluster of matches, not simply the earliest:
  // navigation lists at the top of a page mention many terms once, and a
  // snippet cut there shows the menu instead of the content.
  const matches = [...folded.matchAll(pattern)].slice(0, 120);
  let at = -1;
  let bestScore = -1;
  for (const m of matches) {
    if (m.index === undefined) continue;
    const windowStart = Math.max(0, m.index - 70);
    const windowEnd = m.index + 140;
    const inWindow = matches.filter(
      (other) => other.index !== undefined && other.index >= windowStart && other.index < windowEnd,
    );
    const distinct = new Set(inWindow.map((other) => other[0].toLowerCase())).size;
    // Prose bonus: a contents list repeats every heading and error code
    // in a dense run of names, which beats real content on match count
    // alone. Content windows carry ordinary lowercase words; a list of
    // codes and titles carries far fewer.
    const prose = (doc.text.slice(windowStart, windowEnd).match(/\b[a-z]{3,}\b/g) ?? []).length;
    const score = distinct * 10 + Math.min(9, inWindow.length) + Math.min(8, prose / 3);
    if (score > bestScore) { bestScore = score; at = m.index; }
  }
  if (at < 0) at = 0;
  return snippetAround(doc, pattern, at);
}

function snippetAround(
  doc: IndexedDoc,
  pattern: RegExp,
  at: number,
): { snippet: string; anchor: number } {
  let start = Math.max(0, at - 70);
  let end = Math.min(doc.text.length, at + 140);
  // Do not cut words in half at the window edges when a space is near.
  if (start > 0) {
    const space = doc.text.indexOf(" ", start);
    if (space > start && space < at) start = space + 1;
  }
  if (end < doc.text.length) {
    const space = doc.text.lastIndexOf(" ", end);
    if (space > at) end = space;
  }
  let snippet = doc.text.slice(start, end);
  snippet = snippet.trim();
  // Neutralize ** pairs that are literally in the page text (markdown
  // documentation is full of them): a zero-width space between the two
  // asterisks keeps them from pairing up with the genuine match markers
  // added below and rendering as highlights. The replacement is the same
  // length, so folded-match offsets below stay aligned.
  snippet = snippet.replace(/\*\*/g, "*\u200b*");
  const foldedSnippet = foldForSearch(snippet);
  let highlighted = "";
  let cursor = 0;
  for (const m of foldedSnippet.matchAll(pattern)) {
    if (m.index === undefined) continue;
    highlighted += snippet.slice(cursor, m.index) + "**" + snippet.slice(m.index, m.index + m[0].length) + "**";
    cursor = m.index + m[0].length;
  }
  highlighted += snippet.slice(cursor);
  return {
    snippet: (start > 0 ? "\u2026" : "") + highlighted + (end < doc.text.length ? "\u2026" : ""),
    anchor: at,
  };
}

export function search(
  index: Index,
  query: string,
  opts: { limit?: number; offset?: number; source?: string | undefined } = {},
): SearchOutcome {
  const started = performance.now();
  const limit = Math.max(0, Math.floor(opts.limit ?? 10) || 0);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0) || 0);
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) {
    return { total: 0, timeMs: 0, results: [] };
  }
  const n = index.docs.length;
  const scores = new Map<number, number>();

  for (const term of terms) {
    // hasOwn guard: a query term like "toString" must not pick up
    // Object.prototype members when it is absent from the index.
    const posting = Object.hasOwn(index.postings, term)
      ? index.postings[term]
      : undefined;
    if (!posting) continue;
    const df = posting.length;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    for (const [docId, positions] of posting) {
      const doc = index.docs[docId];
      if (!doc) continue;
      if (opts.source && doc.source !== opts.source) continue;
      const tf = positions.length;
      const dl = doc.len;
      const avgLen = index.avgLen > 0 ? index.avgLen : Math.max(dl, 1);
      const denom = tf + K1 * (1 - B + (B * dl) / avgLen);
      scores.set(docId, (scores.get(docId) ?? 0) + idf * ((tf * (K1 + 1)) / denom));
    }
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const results = ranked.slice(offset, offset + limit).flatMap(([docId, score]) => {
    const doc = index.docs[docId];
    if (!doc) return [];
    const { snippet, anchor } = makeSnippet(doc, terms, query);
    // Section jump: the last headed section starting at or before the
    // matched text is the one the match sits in. Link straight to it.
    let section: PageSection | undefined;
    for (const sec of doc.sections ?? []) {
      if (sec.offset <= anchor) section = sec;
      else break;
    }
    const url = section
      ? `${doc.url.split("#")[0]}#${encodeURIComponent(section.id)}`
      : doc.url;
    return [
      {
        url,
        source: doc.source,
        title: doc.title,
        score: Number(score.toFixed(3)),
        snippet,
        ...(section ? { section: { id: section.id, heading: section.heading } } : {}),
      },
    ];
  });
  return {
    total: ranked.length,
    timeMs: Number((performance.now() - started).toFixed(2)),
    results,
  };
}

export interface IndexStats {
  documents: number;
  terms: number;
  avgDocLength: number;
  sources: Record<string, number>;
  builtAt: string;
  topTerms: { term: string; documents: number }[];
}

export function stats(index: Index): IndexStats {
  const topTerms = Object.entries(index.postings)
    .map(([term, posting]) => ({ term, documents: posting.length }))
    .sort((a, b) => b.documents - a.documents)
    .slice(0, 25);
  return {
    documents: index.docs.length,
    terms: Object.keys(index.postings).length,
    avgDocLength: Math.round(index.avgLen > 0 ? index.avgLen : 0),
    sources: index.sources,
    builtAt: index.builtAt,
    topTerms,
  };
}
