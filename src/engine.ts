// The Quarry engine: inverted index with positions + BM25 ranking +
// snippet generation. Written for this project, with no search libraries.
//
// Ranking, stated plainly: BM25F over three fields. A title match weighs
// three times a body match and a heading match twice, applied to the
// per-field term frequencies before saturation, with each field length
// normalised against its own average. Heading text is not also counted
// as body text, and a heading that repeats the title is not counted
// twice, so the weights are the effective weights. Body positions are
// surface token ordinals in the stored text, stopwords included, and
// they drive the phrase and proximity bonus. Unquoted queries are OR
// queries with a coordination factor: matching more of the query terms
// ranks higher, a quoted phrase must appear as written, and a term
// after "not" or a leading "-" excludes pages containing it.
//
// Result contract: snippet, title, url and section are raw text from
// the crawled page. The snippet carries ** markers around matched
// words and nothing else is markup. A consumer that puts any of these
// fields into HTML must escape them first and must check the url
// scheme before using it as a link target.
import { foldWord, tokenize, tokenizeDetailed, type PageSection, type TokenDetail } from "./text.ts";
import type { CrawledPage } from "./crawler.ts";

export interface IndexedDoc {
  url: string;
  source: string;
  title: string;
  text: string;
  // Body token count, heading tokens excluded. This is the length BM25
  // normalises against, so a long title cannot penalise a page.
  len: number;
  titleLen?: number;
  headingLen?: number;
  // Heading lines, newline separated, for phrase checks and for a
  // snippet when the match is in a heading only.
  headings?: string;
  // Headed sections with fragment ids, when the crawl captured them.
  // Absent on indexes built before sections existed; those results
  // link to the top of the page until the source is recrawled.
  sections?: PageSection[];
}

// Version 2 posting entry: [docId, titleTf, headingTf, bodyTf,
// bodyPositions]. Positions are surface token ordinals in the body
// text. Version 1 entries were [docId, positions[]] over a repeated
// title/headings/body stream; search still reads them so an index
// built before this change keeps answering until it is rebuilt.
export type PostingEntry =
  | [number, number, number, number, number[]]
  | [number, number[]];

export interface Index {
  version: number;
  builtAt: string;
  docs: IndexedDoc[];
  postings: Record<string, PostingEntry[]>;
  avgLen: number;
  avgTitleLen?: number;
  avgHeadingLen?: number;
  sources: Record<string, number>; // source name -> doc count
}

const K1 = 1.2;
const B = 0.75;
const FIELD_WEIGHTS = { title: 3, heading: 2, body: 1 } as const;

// Bounds at the engine API, so a caller cannot make search or indexing
// do unbounded work: query length and term count, results per call,
// stored text per page and positions kept per term per page.
const MAX_QUERY_CHARS = 500;
const MAX_QUERY_TERMS = 32;
const MAX_LIMIT = 50;
const MAX_OFFSET = 10_000;
const MAX_DOC_CHARS = 200_000;
const MAX_TITLE_CHARS = 2_000;
const MAX_HEADING_CHARS = 10_000;
const MAX_POSITIONS_PER_TERM = 500;
const MAX_SNIPPET_SCAN_CHARS = 1_000_000;

// Boilerplate cut, applied at index time: documentation templates append
// community/footer blocks inside <main> (MDN's "Help improve MDN" panel is
// the big one: it put "contributor" in 98% of pages). A marker only cuts
// in the latter half of the page, and only when the page is not plainly
// about the marker phrase, so a page genuinely about contributing is not
// truncated. Every occurrence is considered, so an early genuine mention
// does not disable the later template block.
const BOILERPLATE_MARKERS = [
  "help improve mdn",
  "was this page helpful",
  "this page was last modified",
];

export function stripBoilerplate(text: string): string {
  let cut = text.length;
  for (const marker of BOILERPLATE_MARKERS) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${marker.split(" ").join("\\s+")}(?![\\p{L}\\p{N}])`,
      "giu",
    );
    const occurrences: number[] = [];
    for (const m of text.matchAll(pattern)) {
      if (m.index !== undefined) occurrences.push(m.index);
      if (occurrences.length > 20) break;
    }
    // A page that returns to the phrase again and again is about it.
    if (occurrences.length >= 4) continue;
    for (const at of occurrences) {
      if (at >= text.length * 0.5 && at < cut) {
        cut = at;
        break;
      }
    }
  }
  return text.slice(0, cut).trimEnd();
}

function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(" ");
  return (space > max * 0.8 ? slice.slice(0, space) : slice).trimEnd();
}

function countTerms(tokens: TokenDetail[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    for (const term of new Set(token.terms)) {
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  return counts;
}

function indexableCount(tokens: TokenDetail[]): number {
  let n = 0;
  for (const token of tokens) if (token.terms.length > 0) n++;
  return n;
}

// A trailing brand segment ("Promise | MDN") is the same on every page
// from a source, so at title weight it pollutes every ranking. Strip it
// only when the segment is exactly a known brand, exactly the source
// name, or a segment repeated as the suffix of many titles in the same
// build. "Foo | Reactivity" and "Foo - Node.jsx" keep their suffixes:
// the brand must be the whole segment.
const KNOWN_BRANDS = new Set([
  "mdn", "mdn web docs", "react", "node.js", "typescript",
]);

function splitTitleSuffix(title: string): { head: string; suffix: string } | null {
  const m = /^(.*?)\s*[|\-–—:]\s*([^|\-–—:]{1,60})$/.exec(title.trim());
  if (!m) return null;
  const head = (m[1] ?? "").trim();
  const suffix = (m[2] ?? "").trim();
  if (!head || !suffix || suffix.split(/\s+/).length > 4) return null;
  return { head, suffix };
}

function cleanTitle(
  title: string,
  source: string,
  repeatedSuffixes: Set<string>,
): string {
  const split = splitTitleSuffix(title);
  if (!split) return title.trim();
  const folded = foldWord(split.suffix);
  if (
    KNOWN_BRANDS.has(folded) ||
    folded === foldWord(source) ||
    repeatedSuffixes.has(folded)
  ) {
    return split.head;
  }
  return title.trim();
}

export function buildIndex(pages: CrawledPage[]): Index {
  const docs: IndexedDoc[] = [];
  // Maps, not plain objects: documentation text contains terms like
  // "constructor" and "__proto__" that collide with Object.prototype,
  // and a source could be named the same way.
  const postingsMap = new Map<string, PostingEntry[]>();
  const sourcesMap = new Map<string, number>();
  let totalLen = 0;
  let bodyDocs = 0;
  let totalTitleLen = 0;
  let titleDocs = 0;
  let totalHeadingLen = 0;
  let headingDocs = 0;

  const usable = (Array.isArray(pages) ? pages : []).filter(
    (p) =>
      p &&
      typeof p.url === "string" &&
      typeof p.source === "string" &&
      typeof p.title === "string" &&
      typeof p.headings === "string" &&
      typeof p.text === "string",
  );

  // Suffix segments repeated across titles are brand furniture.
  const suffixCounts = new Map<string, number>();
  for (const page of usable) {
    const split = splitTitleSuffix(page.title);
    if (split) {
      const key = foldWord(split.suffix);
      suffixCounts.set(key, (suffixCounts.get(key) ?? 0) + 1);
    }
  }
  const repeatedSuffixes = new Set<string>();
  for (const [suffix, count] of suffixCounts) {
    if (count >= 3 && count >= usable.length * 0.25) repeatedSuffixes.add(suffix);
  }

  const seenUrls = new Set<string>();
  const seenContent = new Map<string, string>();

  for (const page of usable) {
    // The same page twice, by URL or by identical content under two
    // URLs, is one document. Indexing both inflates document frequency
    // and returns the same result twice.
    if (seenUrls.has(page.url)) continue;
    let hash = 2166136261;
    for (let i = 0; i < page.text.length; i++) {
      hash ^= page.text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const contentKey = `${page.text.length}:${hash >>> 0}`;
    const priorText = seenContent.get(contentKey);
    if (priorText !== undefined && priorText === page.text) continue;

    const rawText = truncateAtWord(page.text, MAX_DOC_CHARS);
    const text = stripBoilerplate(rawText);
    const title = truncateAtWord(page.title.trim(), MAX_TITLE_CHARS);
    const clean = cleanTitle(title, page.source, repeatedSuffixes);

    const headingLines = truncateAtWord(page.headings, MAX_HEADING_CHARS)
      .split(/\n+/)
      .map((h) => h.trim())
      .filter(Boolean);
    // Headings that only appear in the boilerplate tail that was cut,
    // or that are the boilerplate marker itself, do not get indexed
    // through the headings field after the body cut removed them.
    const cutTail = rawText.slice(text.length);
    const keptHeadings = headingLines.filter((line) => {
      const foldedLine = foldWord(line);
      if (BOILERPLATE_MARKERS.some((marker) => foldedLine.includes(marker))) return false;
      if (cutTail && cutTail.includes(line) && !text.includes(line)) return false;
      return true;
    });
    // A first heading that repeats the title is the title again, not a
    // second field occurrence.
    const fieldHeadings = [...keptHeadings];
    if (
      fieldHeadings.length > 0 &&
      (foldWord(fieldHeadings[0] ?? "") === foldWord(clean) ||
        foldWord(fieldHeadings[0] ?? "") === foldWord(title))
    ) {
      fieldHeadings.shift();
    }

    const titleTokens = tokenizeDetailed(clean);
    const headingTokens = tokenizeDetailed(fieldHeadings.join("\n"));
    const bodyTokens = tokenizeDetailed(text);

    const titleCounts = countTerms(titleTokens);
    const headingCounts = countTerms(headingTokens);
    const bodyCounts = countTerms(bodyTokens);
    // Heading text sits inside the body text. Subtract one body
    // occurrence for each heading occurrence that is actually present
    // in the body, so a heading term weighs heading weight, not
    // heading plus body.
    const foldedText = foldWord(text);
    let subtractedTokens = 0;
    for (const line of keptHeadings) {
      if (!foldedText.includes(foldWord(line))) continue;
      const lineTokens = tokenizeDetailed(line);
      subtractedTokens += indexableCount(lineTokens);
      for (const [term, n] of countTerms(lineTokens)) {
        const current = bodyCounts.get(term) ?? 0;
        if (current <= n) bodyCounts.delete(term);
        else bodyCounts.set(term, current - n);
      }
    }

    const titleLen = indexableCount(titleTokens);
    const headingLen = indexableCount(headingTokens);
    const bodyLen = Math.max(0, indexableCount(bodyTokens) - subtractedTokens);
    if (titleCounts.size === 0 && headingCounts.size === 0 && bodyCounts.size === 0) {
      // An empty or stopword-only page can never match. Counting it in
      // the corpus size and average length only distorts every score.
      continue;
    }

    const docId = docs.length;
    seenUrls.add(page.url);
    seenContent.set(contentKey, page.text);

    const positions = new Map<string, number[]>();
    for (const token of bodyTokens) {
      for (const term of new Set(token.terms)) {
        const arr = positions.get(term);
        if (arr) {
          if (arr.length < MAX_POSITIONS_PER_TERM) arr.push(token.ordinal);
        } else {
          positions.set(term, [token.ordinal]);
        }
      }
    }

    const terms = new Set<string>([
      ...titleCounts.keys(),
      ...headingCounts.keys(),
      ...bodyCounts.keys(),
      ...positions.keys(),
    ]);
    for (const term of terms) {
      const entry: PostingEntry = [
        docId,
        titleCounts.get(term) ?? 0,
        headingCounts.get(term) ?? 0,
        bodyCounts.get(term) ?? 0,
        positions.get(term) ?? [],
      ];
      const arr = postingsMap.get(term);
      if (arr) arr.push(entry);
      else postingsMap.set(term, [entry]);
    }

    // Boilerplate stripping only cuts the tail, so section offsets
    // stay valid; drop sections that fell into the cut part, and keep
    // them in offset order whatever order the crawl produced.
    const sections = (Array.isArray(page.sections) ? page.sections : [])
      .filter(
        (sec) =>
          sec &&
          typeof sec.id === "string" &&
          typeof sec.heading === "string" &&
          Number.isFinite(sec.offset) &&
          sec.offset >= 0 &&
          sec.offset <= text.length,
      )
      .map((sec) => ({ id: sec.id, heading: sec.heading, offset: sec.offset }))
      .sort((a, b) => a.offset - b.offset);
    docs.push({
      url: page.url,
      source: page.source,
      title,
      text,
      len: bodyLen,
      titleLen,
      headingLen,
      ...(fieldHeadings.length ? { headings: fieldHeadings.join("\n") } : {}),
      ...(sections.length ? { sections } : {}),
    });
    sourcesMap.set(page.source, (sourcesMap.get(page.source) ?? 0) + 1);
    if (bodyLen > 0) {
      totalLen += bodyLen;
      bodyDocs++;
    }
    if (titleLen > 0) {
      totalTitleLen += titleLen;
      titleDocs++;
    }
    if (headingLen > 0) {
      totalHeadingLen += headingLen;
      headingDocs++;
    }
  }

  return {
    version: 2,
    builtAt: new Date().toISOString(),
    docs,
    postings: Object.fromEntries(postingsMap),
    avgLen: bodyDocs ? totalLen / bodyDocs : 0,
    avgTitleLen: titleDocs ? totalTitleLen / titleDocs : 0,
    avgHeadingLen: headingDocs ? totalHeadingLen / headingDocs : 0,
    sources: Object.fromEntries(sourcesMap),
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

// ---------- query parsing ----------

interface ParsedQuery {
  terms: string[]; // positive index terms, deduped, in query order
  termOrdinals: Map<string, number>; // first surface ordinal per term
  phrases: string[][]; // quoted phrases, as canonical token sequences
  negativeTerms: string[];
  negativePhrases: string[][];
  positiveSequence: string[];
}

function phraseSequence(text: string): string[] {
  return tokenizeDetailed(text).map((t) => t.term);
}

function parseQuery(rawQuery: string): ParsedQuery {
  const query = rawQuery.slice(0, MAX_QUERY_CHARS);
  const phrases: string[][] = [];
  const negativePhrases: string[][] = [];
  const phraseTerms: string[] = [];
  const negativeChunks: string[] = [];
  // Quoted phrases, optionally negated with a leading "-".
  const withoutPhrases = query.replace(
    /(-)?"([^"]+)"/g,
    (_m, minus: string | undefined, inner: string) => {
      const seq = phraseSequence(inner);
      if (seq.length > 0) (minus ? negativePhrases : phrases).push(seq);
      if (!minus) {
        for (const token of tokenizeDetailed(inner)) phraseTerms.push(...token.terms);
      }
      return " ";
    },
  );
  // Negation: "-term" and "not term". A lone trailing "not" with
  // nothing after it stays a searchable term.
  const positiveChunks: string[] = [];
  const words = withoutPhrases.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (/^not$/i.test(word) && i + 1 < words.length) {
      negativeChunks.push(words[i + 1] ?? "");
      i++;
    } else if (word.startsWith("-") && word.length > 1) {
      negativeChunks.push(word.slice(1));
    } else {
      positiveChunks.push(word);
    }
  }
  const positiveText = positiveChunks.join(" ");
  const detailed = tokenizeDetailed(positiveText);
  const terms: string[] = [];
  const termOrdinals = new Map<string, number>();
  for (const token of detailed) {
    for (const term of token.terms) {
      if (!termOrdinals.has(term)) {
        termOrdinals.set(term, token.ordinal);
        terms.push(term);
      }
    }
  }
  // Quoted phrase words are also positive terms for ranking.
  for (const term of phraseTerms) {
    if (!termOrdinals.has(term)) {
      termOrdinals.set(term, terms.length);
      terms.push(term);
    }
  }
  const negativeTerms = [
    ...new Set(negativeChunks.flatMap((chunk) => tokenize(chunk))),
];
  return {
    terms: terms.slice(0, MAX_QUERY_TERMS),
    termOrdinals,
    phrases,
    negativeTerms: negativeTerms.slice(0, MAX_QUERY_TERMS),
    negativePhrases,
    positiveSequence: phrases[0] ?? detailed.map((t) => t.term),
  };
}

// Does this canonical token sequence appear in the text, as written?
// Identifier tokens compare whole, so the phrase for an error code
// does not match a longer code that merely starts with it, and an
// underscore is part of the token, not a boundary.
function containsPhrase(text: string, seq: string[]): boolean {
  if (seq.length === 0) return false;
  const tokens = tokenizeDetailed(text, MAX_SNIPPET_SCAN_CHARS);
  outer: for (let i = 0; i + seq.length <= tokens.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (tokens[i + j]?.term !== seq[j]) continue outer;
    }
    return true;
  }
  return false;
}

function docContainsPhrase(doc: IndexedDoc, seq: string[]): boolean {
  return (
    containsPhrase(doc.title, seq) ||
    (doc.headings ? containsPhrase(doc.headings, seq) : false) ||
    containsPhrase(doc.text, seq)
  );
}

// ---------- snippets ----------

interface SnippetMatch {
  token: TokenDetail;
  matchedTerms: string[];
}

// A surface token matches when one of its index terms is a query term.
// One guard: when the query names a compound identifier exactly, a
// different compound that merely shares parts is not a match, so
// searching an error code does not highlight a longer code in a
// contents list. Searching the plain words still highlights the code.
function matchTokens(
  tokens: TokenDetail[],
  queryTerms: Set<string>,
  compoundQueryTerms: Set<string>,
): SnippetMatch[] {
  const matches: SnippetMatch[] = [];
  for (const token of tokens) {
    const matched = token.terms.filter((t) => queryTerms.has(t));
    if (matched.length === 0) continue;
    const isCompound = /[._-]/.test(token.term);
    if (
      isCompound &&
      compoundQueryTerms.size > 0 &&
      !compoundQueryTerms.has(token.term)
    ) {
      continue;
    }
    matches.push({ token, matchedTerms: matched });
  }
  return matches;
}

// Start offsets of ordinary words, for prose counting by binary
// search. Ordinary words in any case or script count: Title Case and
// accented prose are prose, not a contents list.
function proseStarts(tokens: TokenDetail[]): number[] {
  const starts: number[] = [];
  for (const token of tokens) {
    if (/^\p{L}{3,}$/u.test(token.surface)) starts.push(token.start);
  }
  return starts;
}

function countInRange(sorted: number[], start: number, end: number): number {
  const lowerBound = (value: number): number => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[mid] ?? 0) < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return lowerBound(end) - lowerBound(start);
}

function highlightWindow(
  text: string,
  start: number,
  end: number,
  matches: SnippetMatch[],
): string {
  const windowText = text.slice(start, end);
  let out = "";
  let cursor = 0;
  const inWindow = matches.filter(
    (m) => m.token.start >= start && m.token.end <= end,
  );
  for (const match of inWindow) {
    const relStart = match.token.start - start;
    const relEnd = match.token.end - start;
    if (relEnd <= cursor) continue; // overlapping match, already marked
    if (relStart <= cursor && cursor > 0) {
      // Adjacent or overlapping matches, as with Chinese characters,
      // form one marked run instead of a marker pair per character.
      out = out.slice(0, -2) + windowText.slice(cursor, relEnd) + "**";
      cursor = relEnd;
      continue;
    }
    // Neutralise every literal asterisk outside the genuine markers:
    // a zero-width space after each one means page text such as
    // "***bold***" can never pair up into a highlight, and a literal
    // "*" before a matched word stays outside the mark.
    out += windowText.slice(cursor, relStart).replace(/\*/g, "*\u200b");
    out += "**" + windowText.slice(relStart, relEnd) + "**";
    cursor = relEnd;
  }
  out += windowText.slice(cursor).replace(/\*/g, "*\u200b");
  return out.trim();
}

function snippetAround(
  doc: IndexedDoc,
  tokens: TokenDetail[],
  matches: SnippetMatch[],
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
  const highlighted = highlightWindow(doc.text, start, end, matches);
  void tokens;
  return {
    snippet:
      (start > 0 ? "\u2026" : "") +
      highlighted +
      (end < doc.text.length ? "\u2026" : ""),
    anchor: at,
  };
}

function makeSnippet(
  doc: IndexedDoc,
  queryTerms: string[],
  phrase: string[],
): { snippet: string; anchor: number } {
  const termSet = new Set(queryTerms);
  const compoundQueryTerms = new Set(
    queryTerms.filter((t) => /[._-]/.test(t)),
  );
  const tokens = tokenizeDetailed(doc.text, MAX_SNIPPET_SCAN_CHARS);
  const matches = matchTokens(tokens, termSet, compoundQueryTerms);

  if (matches.length === 0) {
    // Title or heading only match: show that field, highlighted, and
    // anchor nowhere, so the result links to the page top instead of
    // a section that does not contain the match.
    for (const field of [doc.title, ...(doc.headings ? doc.headings.split("\n") : [])]) {
      const fieldTokens = tokenizeDetailed(field);
      const fieldMatches = matchTokens(fieldTokens, termSet, compoundQueryTerms);
      if (fieldMatches.length > 0) {
        return {
          snippet: highlightWindow(field, 0, field.length, fieldMatches),
          anchor: -1,
        };
      }
    }
    const end = Math.min(doc.text.length, 210);
    return {
      snippet:
        doc.text.slice(0, end).trim().replace(/\*/g, "*\u200b") +
        (end < doc.text.length ? "\u2026" : ""),
      anchor: -1,
    };
  }

  const prose = proseStarts(tokens);
  // Exact-phrase anchor: a pasted error code or message should land on
  // its own entry, not on the contents list that repeats it among
  // hundreds of similar names. Occurrences are scored by the ordinary
  // prose around them; the list entry is surrounded by more codes,
  // the real entry by its explanation.
  if (phrase.length >= 1 && phrase.join(" ").length >= 4) {
    let bestAt = -1;
    let bestProse = -1;
    outer: for (let i = 0; i + phrase.length <= tokens.length; i++) {
      for (let j = 0; j < phrase.length; j++) {
        if (tokens[i + j]?.term !== phrase[j]) continue outer;
      }
      const at = tokens[i]?.start ?? 0;
      const proseHere = countInRange(prose, at, at + 240);
      if (proseHere > bestProse) {
        bestProse = proseHere;
        bestAt = at;
      }
    }
    if (bestAt >= 0) return snippetAround(doc, tokens, matches, bestAt);
  }

  // Anchor on the densest cluster of matches, not simply the earliest:
  // navigation lists at the top of a page mention many terms once, and a
  // snippet cut there shows the menu instead of the content. Every
  // match in the page is considered, distinctness counts query terms
  // rather than surface forms, and a two-pointer window keeps the scan
  // linear however common the term is.
  let at = matches[0]?.token.start ?? 0;
  let bestScore = -1;
  let right = 0;
  let windowLeft = 0;
  const distinctCounts = new Map<string, number>();
  const addMatch = (m: SnippetMatch, delta: number): void => {
    for (const t of m.matchedTerms) {
      const next = (distinctCounts.get(t) ?? 0) + delta;
      if (next <= 0) distinctCounts.delete(t);
      else distinctCounts.set(t, next);
    }
  };
  for (let left = 0; left < matches.length; left++) {
    const anchorMatch = matches[left];
    if (!anchorMatch) continue;
    const windowStart = Math.max(0, anchorMatch.token.start - 70);
    const windowEnd = anchorMatch.token.start + 140;
    if (right < left) right = left;
    while (
      right < matches.length &&
      (matches[right]?.token.start ?? Infinity) < windowEnd
    ) {
      const m = matches[right];
      if (m) addMatch(m, 1);
      right++;
    }
    while (windowLeft < right && (matches[windowLeft]?.token.start ?? 0) < windowStart) {
      const m = matches[windowLeft];
      if (m) addMatch(m, -1);
      windowLeft++;
    }
    const inWindow = right - windowLeft;
    // Prose bonus: a contents list repeats every heading and error code
    // in a dense run of names, which beats real content on match count
    // alone. Content windows carry ordinary words; a list of codes and
    // titles carries far fewer.
    const proseInWindow = countInRange(prose, windowStart, windowEnd);
    const score =
      distinctCounts.size * 10 +
      Math.min(9, inWindow) +
      Math.min(8, proseInWindow / 3);
    if (score > bestScore) {
      bestScore = score;
      at = anchorMatch.token.start;
    }
  }
  return snippetAround(doc, tokens, matches, at);
}

// ---------- search ----------

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function validDoc(doc: unknown): doc is IndexedDoc {
  if (!doc || typeof doc !== "object") return false;
  const d = doc as IndexedDoc;
  return (
    typeof d.url === "string" &&
    typeof d.source === "string" &&
    typeof d.title === "string" &&
    typeof d.text === "string"
  );
}

function validIndex(index: Index): boolean {
  return (
    !!index &&
    (index.version === 1 || index.version === 2) &&
    Array.isArray(index.docs) &&
    !!index.postings &&
    typeof index.postings === "object" &&
    !!index.sources &&
    typeof index.sources === "object"
  );
}

interface Candidate {
  score: number;
  matched: Set<string>;
  idfSum: number;
  bodyPositions: Map<string, number[]>;
}

export function search(
  index: Index,
  query: string,
  opts: { limit?: number; offset?: number; source?: string | undefined } = {},
): SearchOutcome {
  const started = performance.now();
  const done = (total: number, results: Result[]): SearchOutcome => ({
    total,
    timeMs: Number((performance.now() - started).toFixed(2)),
    results,
  });
  // A non-finite limit or offset falls back to the default instead of
  // silently returning nothing or everything.
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(0, Math.floor(finiteOr(opts.limit, 10))),
  );
  const offset = Math.min(
    MAX_OFFSET,
    Math.max(0, Math.floor(finiteOr(opts.offset, 0))),
  );
  if (!validIndex(index) || typeof query !== "string") return done(0, []);
  const parsed = parseQuery(query);
  const terms = parsed.terms;
  if (terms.length === 0) return done(0, []);

  const docs = index.docs;
  const n = docs.filter(validDoc).length;
  if (n === 0) return done(0, []);
  const avgLen = finiteOr(index.avgLen, 0);
  const avgTitleLen = finiteOr(index.avgTitleLen, 0);
  const avgHeadingLen = finiteOr(index.avgHeadingLen, 0);

  const excluded = new Set<number>();
  for (const term of parsed.negativeTerms) {
    const posting = Object.hasOwn(index.postings, term)
      ? index.postings[term]
      : undefined;
    if (!Array.isArray(posting)) continue;
    for (const entry of posting) {
      if (Array.isArray(entry) && Number.isInteger(entry[0])) {
        excluded.add(entry[0]);
      }
    }
  }

  const candidates = new Map<number, Candidate>();
  for (const term of terms) {
    // hasOwn guard: a query term like "toString" must not pick up
    // Object.prototype members when it is absent from the index.
    const posting = Object.hasOwn(index.postings, term)
      ? index.postings[term]
      : undefined;
    if (!Array.isArray(posting)) continue;
    // Document frequency counts valid entries only, so a malformed
    // posting cannot skew the idf or produce a NaN score.
    const valid: { docId: number; entry: PostingEntry }[] = [];
    for (const entry of posting) {
      if (!Array.isArray(entry)) continue;
      const docId = entry[0];
      if (!Number.isInteger(docId) || !validDoc(docs[docId])) continue;
      if (index.version === 2 && entry.length >= 5) {
        const [, titleTf, headingTf, bodyTf] = entry as [
          number, number, number, number, number[],
        ];
        const tfs = [titleTf, headingTf, bodyTf];
        if (!tfs.every((tf) => Number.isFinite(tf) && tf >= 0)) continue;
        if (tfs.every((tf) => tf === 0)) continue;
      } else {
        const oldPositions = (entry as [number, number[]])[1];
        if (!Array.isArray(oldPositions) || oldPositions.length === 0) continue;
      }
      valid.push({ docId, entry });
    }
    const df = valid.length;
    if (df === 0) continue;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    for (const { docId, entry } of valid) {
      const doc = docs[docId] as IndexedDoc;
      if (opts.source && doc.source !== opts.source) continue;
      if (excluded.has(docId)) continue;
      let combinedTf = 0;
      let positions: number[] = [];
      if (index.version === 2 && entry.length >= 5) {
        const [, titleTf, headingTf, bodyTf, bodyPositions] = entry as [
          number, number, number, number, number[],
        ];
        const field = (
          tf: number,
          len: number | undefined,
          avg: number,
          weight: number,
        ): number => {
          if (!Number.isFinite(tf) || tf <= 0) return 0;
          const safeLen = Number.isFinite(len) && (len as number) > 0 ? (len as number) : Math.max(tf, 1);
          const safeAvg = avg > 0 ? avg : safeLen;
          return weight * (tf / (1 - B + (B * safeLen) / safeAvg));
        };
        combinedTf =
          field(titleTf, doc.titleLen, avgTitleLen, FIELD_WEIGHTS.title) +
          field(headingTf, doc.headingLen, avgHeadingLen, FIELD_WEIGHTS.heading) +
          field(bodyTf, doc.len, avgLen, FIELD_WEIGHTS.body);
        positions = Array.isArray(bodyPositions)
          ? bodyPositions.filter((p) => Number.isFinite(p))
          : [];
        // A heading-only occurrence still has a body position, because
        // the heading text is in the body; keep it for phrase checks.
        if (combinedTf <= 0 && positions.length === 0) continue;
        if (combinedTf <= 0) combinedTf = FIELD_WEIGHTS.heading;
      } else {
        // Version 1 entry: positions in the repeated stream, whose
        // length is the old weighted term frequency.
        const oldPositions = (entry as [number, number[]])[1];
        if (!Array.isArray(oldPositions) || oldPositions.length === 0) continue;
        const tf = oldPositions.length;
        const dl = Number.isFinite(doc.len) && doc.len > 0 ? doc.len : Math.max(tf, 1);
        const safeAvg = avgLen > 0 ? avgLen : dl;
        combinedTf = tf / (1 - B + (B * dl) / safeAvg);
        positions = [];
      }
      if (!Number.isFinite(combinedTf) || combinedTf <= 0) continue;
      const score = idf * ((combinedTf * (K1 + 1)) / (combinedTf + K1));
      if (!Number.isFinite(score)) continue;
      let candidate = candidates.get(docId);
      if (!candidate) {
        candidate = {
          score: 0,
          matched: new Set(),
          idfSum: 0,
          bodyPositions: new Map(),
        };
        candidates.set(docId, candidate);
      }
      candidate.score += score;
      candidate.matched.add(term);
      candidate.idfSum += idf;
      if (positions.length > 0) candidate.bodyPositions.set(term, positions);
    }
  }

  // Coordination, phrase and proximity: a page matching every query
  // term, in order and close together, beats a page repeating one rare
  // term. The exact-phrase bonus uses the stored body positions and
  // the query's own token gaps, so stopwords between terms are
  // accounted for rather than making distant words look adjacent.
  const orderedTerms = terms.filter((t) => parsed.termOrdinals.has(t));
  for (const [docId, candidate] of candidates) {
    const coverage = candidate.matched.size / terms.length;
    candidate.score *= 0.5 + 0.5 * coverage;
    if (terms.length >= 2 && candidate.matched.size === terms.length) {
      const doc = docs[docId] as IndexedDoc;
      let phrase = false;
      let proximity = false;
      const positionSets = orderedTerms.map(
        (t) => new Set(candidate.bodyPositions.get(t) ?? []),
      );
      if (positionSets.every((s) => s.size > 0)) {
        const baseOrdinal = parsed.termOrdinals.get(orderedTerms[0] ?? "") ?? 0;
        const gaps = orderedTerms.map(
          (t) => (parsed.termOrdinals.get(t) ?? 0) - baseOrdinal,
        );
        for (const start of positionSets[0] ?? []) {
          if (gaps.every((gap, i) => positionSets[i]?.has(start + gap))) {
            phrase = true;
            break;
          }
        }
        if (!phrase) {
          const span = Math.max(8, terms.length * 4);
          const firsts = [...(positionSets[0] ?? [])];
          outer: for (const start of firsts) {
            for (let i = 1; i < positionSets.length; i++) {
              const positions = candidate.bodyPositions.get(orderedTerms[i] ?? "") ?? [];
              let near = false;
              for (const p of positions) {
                if (p > start + span) break;
                if (p >= start) {
                  near = true;
                  break;
                }
              }
              if (!near) continue outer;
            }
            proximity = true;
            break;
          }
        }
      }
      if (!phrase && parsed.phrases.length === 0) {
        const seq = parsed.positiveSequence;
        if (seq.length >= 2 && (containsPhrase(doc.title, seq) || (doc.headings ? containsPhrase(doc.headings, seq) : false))) {
          phrase = true;
        }
      }
      if (phrase) candidate.score += 0.5 * candidate.idfSum;
      else if (proximity) candidate.score += 0.2 * candidate.idfSum;
    }
  }

  let ranked = [...candidates.entries()]
    .filter(([, c]) => Number.isFinite(c.score) && c.score > 0)
    .sort((a, b) => {
      if (b[1].score !== a[1].score) return b[1].score - a[1].score;
      // Stable tie-break, so equal scores page in the same order
      // whatever order the query terms or the index build used.
      const urlA = (docs[a[0]] as IndexedDoc).url;
      const urlB = (docs[b[0]] as IndexedDoc).url;
      return urlA < urlB ? -1 : urlA > urlB ? 1 : a[0] - b[0];
    });

  if (parsed.phrases.length > 0 || parsed.negativePhrases.length > 0) {
    ranked = ranked.filter(([docId]) => {
      const doc = docs[docId] as IndexedDoc;
      return (
        parsed.phrases.every((seq) => docContainsPhrase(doc, seq)) &&
        parsed.negativePhrases.every((seq) => !docContainsPhrase(doc, seq))
      );
    });
  }

  const results = ranked.slice(offset, offset + limit).flatMap(([docId, candidate]) => {
    const doc = docs[docId] as IndexedDoc;
    const { snippet, anchor } = makeSnippet(doc, terms, parsed.positiveSequence);
    // Section jump: the last headed section starting at or before the
    // matched text is the one the match sits in. Link straight to it.
    // Sections are sorted here rather than trusted to arrive sorted,
    // and a match outside the body links to the page top.
    let section: PageSection | undefined;
    if (anchor >= 0) {
      const sections = (Array.isArray(doc.sections) ? doc.sections : [])
        .filter(
          (sec) =>
            sec &&
            typeof sec.id === "string" &&
            typeof sec.heading === "string" &&
            Number.isFinite(sec.offset),
        )
        .sort((a, b) => a.offset - b.offset);
      for (const sec of sections) {
        if (sec.offset <= anchor) section = sec;
        else break;
      }
    }
    let fragment = "";
    if (section) {
      let id = section.id;
      try {
        id = decodeURIComponent(id);
      } catch {
        // keep the raw id
      }
      fragment = `#${encodeURIComponent(id)}`;
    }
    const url = section ? `${doc.url.split("#")[0]}${fragment}` : doc.url;
    return [
      {
        url,
        source: doc.source,
        title: doc.title,
        score: Number(candidate.score.toFixed(6)),
        snippet,
        ...(section ? { section: { id: section.id, heading: section.heading } } : {}),
      },
    ];
  });
  return done(ranked.length, results);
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
  if (!validIndex(index)) {
    return {
      documents: 0,
      terms: 0,
      avgDocLength: 0,
      sources: {},
      builtAt: "",
      topTerms: [],
    };
  }
  // Top terms by document count, ties broken by term so the list is
  // stable, keeping only the best 25 instead of sorting the whole
  // vocabulary on every call.
  const top: { term: string; documents: number }[] = [];
  let termCount = 0;
  for (const [term, posting] of Object.entries(index.postings)) {
    if (!Array.isArray(posting)) continue;
    termCount++;
    const documents = posting.length;
    if (
      top.length < 25 ||
      documents > (top[top.length - 1]?.documents ?? 0) ||
      (documents === top[top.length - 1]?.documents &&
        term < (top[top.length - 1]?.term ?? ""))
    ) {
      top.push({ term, documents });
      top.sort(
        (a, b) =>
          b.documents - a.documents || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0),
      );
      if (top.length > 25) top.length = 25;
    }
  }
  const sources: Record<string, number> = {};
  for (const [name, count] of Object.entries(index.sources)) {
    if (Number.isFinite(count)) {
      Object.defineProperty(sources, name, {
        value: count,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return {
    documents: index.docs.filter(validDoc).length,
    terms: termCount,
    avgDocLength: Math.round(
      Number.isFinite(index.avgLen) && index.avgLen > 0 ? index.avgLen : 0,
    ),
    // A copy: mutating the returned object must not mutate the index.
    sources,
    builtAt: typeof index.builtAt === "string" ? index.builtAt : "",
    topTerms: top,
  };
}
