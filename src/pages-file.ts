// Shared reader for data/pages.jsonl, the crawler's output file: one
// JSON page per line. Used by both the crawl CLI (resume set) and the
// index builder (dedupe), which previously each carried their own copy
// of this loop and had already drifted apart.
import { closeSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { normalizeUrl, type CrawledPage } from "./crawler.ts";
import type { PageSection } from "./text.ts";

// Bounds so a crafted or runaway pages file cannot exhaust memory in
// either consumer. The corpus this serves is a few thousand pages of
// extracted text; both caps sit far above that and fail with a clear
// message instead of an out-of-memory kill.
export const MAX_PAGES_FILE_BYTES = 1_000_000_000;
export const MAX_PAGE_LINE_BYTES = 16_000_000;

export interface ReadPagesOptions {
  maxBytes?: number;
  maxLineBytes?: number;
}

// A line counts as a page only when it parses to an object whose five
// fields are strings, whose url, source and text are non-empty, and
// whose url is a usable http(s) URL. Valid JSON of the wrong shape - a
// missing field, a bare number, an empty url, a javascript: URL - used
// to flow through unchecked into the resume set, the index and result
// links. The returned page is rebuilt field by field so extra fields
// in the file are not retained, and the url is stored in normalised
// form so resume and dedupe compare like with like.
function toCrawledPage(value: unknown): CrawledPage | null {
  if (typeof value !== "object" || value === null) return null;
  const p = value as Record<string, unknown>;
  if (
    typeof p.url !== "string" ||
    typeof p.source !== "string" ||
    typeof p.title !== "string" ||
    typeof p.headings !== "string" ||
    typeof p.text !== "string" ||
    !p.url.trim() ||
    !p.source.trim() ||
    !p.text.trim()
  ) {
    return null;
  }
  const url = normalizeUrl(p.url);
  if (!url) return null;
  const page: CrawledPage = {
    url,
    source: p.source,
    title: p.title,
    headings: p.headings,
    text: p.text,
  };
  // Sections are optional (older pages files have none). Keep only
  // well-formed entries; a malformed section must not lose the page.
  // Offsets must land inside the text, ids are unique, and sections
  // come back sorted by offset.
  if (Array.isArray(p.sections)) {
    const seenIds = new Set<string>();
    const sections: PageSection[] = [];
    for (const sec of p.sections as unknown[]) {
      if (typeof sec !== "object" || sec === null) continue;
      const s = sec as Record<string, unknown>;
      if (
        typeof s.id !== "string" ||
        !s.id ||
        typeof s.heading !== "string" ||
        typeof s.offset !== "number" ||
        !Number.isInteger(s.offset) ||
        s.offset < 0 ||
        s.offset > p.text.length ||
        seenIds.has(s.id)
      ) {
        continue;
      }
      seenIds.add(s.id);
      sections.push({ id: s.id, heading: s.heading, offset: s.offset });
    }
    sections.sort((a, b) => a.offset - b.offset);
    page.sections = sections;
  }
  return page;
}

export function readPagesJsonl(path: string, opts: ReadPagesOptions = {}): CrawledPage[] {
  const maxBytes = opts.maxBytes ?? MAX_PAGES_FILE_BYTES;
  const maxLineBytes = opts.maxLineBytes ?? MAX_PAGE_LINE_BYTES;
  const pages: CrawledPage[] = [];
  const fd = openSync(path, "r");
  try {
    const decoder = new StringDecoder("utf-8");
    const chunk = Buffer.alloc(64 * 1024);
    let pending = "";
    let totalBytes = 0;
    let lineNumber = 0;
    let firstLine = true;
    // A parse failure is held back one line: only the final non-empty
    // line may be a torn write from an interrupted crawl and skip
    // silently. Corruption anywhere earlier is reported with its line
    // number instead of vanishing.
    let heldParseError: number | null = null;
    const handleLine = (rawLine: string) => {
      lineNumber++;
      let line = rawLine;
      if (firstLine) {
        firstLine = false;
        if (line.charCodeAt(0) === 0xfeff) line = line.slice(1); // UTF-8 BOM
      }
      if (!line.trim()) return;
      if (heldParseError !== null) {
        console.error(
          `${path}: line ${heldParseError}: skipping unparseable page entry (corrupt line, not a torn final line)`,
        );
        heldParseError = null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        heldParseError = lineNumber;
        return;
      }
      const page = toCrawledPage(parsed);
      if (!page) {
        console.error(
          `${path}: line ${lineNumber}: skipping malformed page entry (expected an object with a usable http(s) url and non-empty source and text, plus string title and headings)`,
        );
        return;
      }
      pages.push(page);
    };
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      totalBytes += read;
      if (totalBytes > maxBytes) {
        throw new Error(
          `${path}: pages file is larger than the ${maxBytes} byte limit, refusing to read it`,
        );
      }
      pending += decoder.write(chunk.subarray(0, read));
      let at = pending.indexOf("\n");
      while (at >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        if (Buffer.byteLength(line, "utf-8") > maxLineBytes) {
          throw new Error(
            `${path}: line ${lineNumber + 1} is larger than the ${maxLineBytes} byte limit, refusing to read it`,
          );
        }
        handleLine(line);
        at = pending.indexOf("\n");
      }
      if (Buffer.byteLength(pending, "utf-8") > maxLineBytes) {
        throw new Error(
          `${path}: line ${lineNumber + 1} is larger than the ${maxLineBytes} byte limit, refusing to read it`,
        );
      }
    }
    pending += decoder.end();
    if (pending) handleLine(pending);
    // A held parse error at end of file is the torn final line.
    return pages;
  } finally {
    closeSync(fd);
  }
}
