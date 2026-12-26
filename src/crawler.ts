// The Quarry crawler: robots.txt aware, per-host politeness delays, small
// per-host concurrency, breadth-first inside an allowlisted path prefix.
// Written for this project, with no crawl libraries.
import { extractPage, type PageSection } from "./text.ts";

export interface CrawledPage {
  url: string;
  source: string;
  title: string;
  headings: string;
  text: string;
  // Optional so pages files written before sections existed still load;
  // those pages simply link to the top until they are recrawled.
  sections?: PageSection[];
}

export const USER_AGENT =
  "QuarryBot/1.0 (search engine; respects robots.txt)";

// Ceilings for values a remote server or a caller can ask us to wait.
// A crawl-delay or Retry-After beyond these is honoured up to the cap
// and logged, so one hostile file cannot park a crawl for hours.
export const MAX_CRAWL_DELAY_MS = 60_000;
export const MAX_RETRY_AFTER_MS = 60_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

// The base a page's relative links resolve against. This is the raw,
// pre-normalisation final URL exactly as the server served it: HTML
// resolves relative links against the document URL, so a directory
// served with a trailing slash resolves inside itself and an
// extensionless route resolves beside itself. Guessing that every
// extensionless path is a directory resolved links one level too deep
// on extensionless routes, and treating a dotted version segment as a
// file guessed the other way. The raw form is tracked separately from
// the normalised form precisely so this stays truthful.
export function linkBase(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return rawUrl;
  }
}

// A path segment that a normalising origin or proxy could turn into a
// separator or a parent reference after routing: an encoded slash or
// backslash, a semicolon path parameter, a dot segment hidden behind
// encoding, or a double-encoded dot or slash. Such URLs string-match
// an allowlist prefix while serving content outside it, so they are
// rejected outright rather than canonicalised into a different page.
function hasDangerousPath(pathname: string): boolean {
  if (/%25(?:2e|2f|5c)/i.test(pathname)) return true;
  for (const segment of pathname.split("/")) {
    if (!segment) continue;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // A malformed escape is left as-is; the checks below still run.
    }
    if (
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes(";") ||
      decoded === "." ||
      decoded === ".." ||
      /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return true;
    }
  }
  return false;
}

// Percent-escapes of unreserved ASCII mean the character itself, so
// /%7Euser and /~user are one page, not two. Other escapes are
// uppercased so /caf%c3%a9 and /caf%C3%A9 also dedupe.
function normaliseEscapes(pathname: string): string {
  return pathname.replace(/%([0-9a-fA-F]{2})/g, (_whole, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(ch) ? ch : "%" + hex.toUpperCase();
  });
}

export function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    // A credentialed URL is never fetched or stored: credentials in a
    // seed, link or redirect target would leak into pages.jsonl and
    // into request logs. Reject instead of silently stripping, so a
    // caller learns the URL was not usable as given.
    if (u.username || u.password) return null;
    if (hasDangerousPath(u.pathname)) return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    u.pathname = normaliseEscapes(u.pathname);
    // A directory URL and its slash-less form are one page, with or
    // without a query string: /docs/?a=1 and /docs?a=1 dedupe.
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    for (const key of [...u.searchParams.keys()]) {
      // Tracking parameters are matched case-insensitively. ref and
      // source are kept: on some documentation sites they select the
      // content, and deleting them stored a different variant under
      // the stripped URL.
      if (key.toLowerCase().startsWith("utm_")) u.searchParams.delete(key);
    }
    // Parameter order does not identify a different page.
    u.searchParams.sort();
    return u.toString();
  } catch {
    return null;
  }
}

// Robots.txt evaluation: RFC 9309 section 2.2.1 group specificity - when
// a group names our own agent, that group's rules govern and the "*"
// group is ignored; the "*" group applies only when no group matches our
// token (Q-ADV-2). Patterns follow RFC 9309: "*" matches any sequence, a
// trailing "$" anchors the match to the end of the path, and when several
// rules match, the longest pattern wins (ties go to Allow).
// RFC 9309 section 2.2.2: before comparison, octets outside ASCII in a
// rule pattern must be percent-encoded (the URL side already is, because
// URL pathname and search are serialised percent-encoded), and
// percent-encoded octets are normalised first, so a pattern written
// /%70rivate/ matches /private/. Patterns are encoded once at parse
// time and specificity compares encoded octet length, so /café/ and
// /caf%C3%A9/ weigh the same.
function encodeRobotsPattern(pattern: string): string {
  let out = "";
  const chars = [...pattern]; // code points, so astral characters encode whole
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    if (ch === "%") {
      const hex = (chars[i + 1] ?? "") + (chars[i + 2] ?? "");
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        const decoded = String.fromCharCode(parseInt(hex, 16));
        out += UNRESERVED.test(decoded) ? decoded : "%" + hex.toUpperCase();
        i += 2;
        continue;
      }
    }
    if ((ch.codePointAt(0) ?? 0) > 0x7f) {
      for (const byte of new TextEncoder().encode(ch)) {
        out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
      continue;
    }
    out += ch;
  }
  return out;
}

// The URL side of the comparison gets the same normalisation as the
// pattern side: unreserved escapes decode, the rest uppercase.
function canonicaliseRobotsTarget(target: string): string {
  return target.replace(/%([0-9a-fA-F]{2})/g, (_whole, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(ch) ? ch : "%" + hex.toUpperCase();
  });
}

function robotsPatternMatches(pattern: string, path: string): boolean {
  let p = pattern;
  let anchored = false;
  if (p.endsWith("$")) {
    anchored = true;
    p = p.slice(0, -1);
  }
  // An unanchored pattern matches a prefix of the path, which is the
  // same as matching the whole path with an implicit trailing "*".
  if (!anchored) p += "*";
  // Hand-rolled wildcard match, not a RegExp: the pattern comes from a
  // remote robots.txt and can carry dozens of "*" wildcards, and the
  // equivalent regex backtracks exponentially on a long non-matching
  // path, hanging the crawl on one hostile or careless file. This
  // greedy matcher is polynomial: every retry advances the position
  // the most recent "*" has consumed up to.
  let pi = 0;
  let ti = 0;
  let starP = -1;
  let starT = -1;
  while (ti < path.length) {
    if (pi < p.length && p[pi] === "*") {
      starP = pi++;
      starT = ti;
    } else if (pi < p.length && p[pi] === path[ti]) {
      pi++;
      ti++;
    } else if (starP >= 0) {
      pi = starP + 1;
      ti = ++starT;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

export interface RobotsLoadOptions {
  // The crawler's start gate, so robots requests (including redirect
  // hops) are spaced like every other request to the host.
  reserveStart?: () => Promise<() => void>;
}

export class Robots {
  // Encoded patterns, prepared once at parse time. Literal prefix
  // patterns (the overwhelming majority in a large file) are indexed
  // in a map keyed by the pattern itself, so the longest literal match
  // is found by looking up each prefix of the target instead of
  // scanning every rule per URL. Anchored literals sit in their own
  // map, and only wildcard patterns are scanned, longest first.
  private disallowWildcards: string[] = [];
  private allowWildcards: string[] = [];
  private disallowLiterals = new Map<string, number>();
  private allowLiterals = new Map<string, number>();
  private disallowExact = new Map<string, number>();
  private allowExact = new Map<string, number>();
  private maxDisallowLength = -1;
  private cache = new Map<string, boolean>();

  private addRule(encoded: string, isAllow: boolean): void {
    const literals = isAllow ? this.allowLiterals : this.disallowLiterals;
    const exact = isAllow ? this.allowExact : this.disallowExact;
    const wildcards = isAllow ? this.allowWildcards : this.disallowWildcards;
    if (!isAllow) this.maxDisallowLength = Math.max(this.maxDisallowLength, encoded.length);
    if (encoded.endsWith("$") && !encoded.slice(0, -1).includes("*")) {
      exact.set(encoded.slice(0, -1), encoded.length);
    } else if (!encoded.includes("*")) {
      literals.set(encoded, encoded.length);
    } else {
      wildcards.push(encoded);
    }
  }

  private longestMatch(
    targets: string[],
    literals: Map<string, number>,
    exact: Map<string, number>,
    wildcards: string[],
    floor: number,
  ): number {
    let longest = floor;
    for (const target of targets) {
      const exactLength = exact.get(target);
      if (exactLength !== undefined) longest = Math.max(longest, exactLength);
      for (let i = 1; i <= target.length; i++) {
        if (i <= longest) continue;
        const length = literals.get(target.slice(0, i));
        if (length !== undefined) longest = Math.max(longest, length);
      }
    }
    for (const pattern of wildcards) {
      if (pattern.length <= longest) break;
      if (targets.some((target) => robotsPatternMatches(pattern, target))) {
        longest = pattern.length;
      }
    }
    return longest;
  }
  // The chosen group's crawl-delay in milliseconds, 0 when none.
  crawlDelayMs = 0;
  // How loading went, for logging: a source zeroed by an unreachable
  // robots.txt must not look like a legitimately empty source.
  outcome = "parsed";

  // A robots set that disallows every path: the pattern "/" prefix-matches
  // all paths, so allows() returns false for everything.
  static disallowAll(outcome = "disallow-all"): Robots {
    const r = new Robots();
    r.addRule("/", false);
    r.outcome = outcome;
    return r;
  }

  static parse(body: string): Robots {
    // Parse into groups first: a group can name several agents on
    // consecutive user-agent lines that share one rule block, and it ends
    // at a user-agent line that appears after rules have already
    // started. Blank lines are ignorable and do not end a group: a
    // blank line between the agent line and its rules used to orphan
    // the rules and allow everything. Group selection happens after
    // the whole file is read, because specificity (Q-ADV-2) is a
    // whole-file decision.
    interface Group {
      agents: Set<string>;
      disallow: string[];
      allow: string[];
      crawlDelayMs: number;
    }
    const groups: Group[] = [];
    let agents = new Set<string>();
    let disallow: string[] = [];
    let allow: string[] = [];
    let crawlDelayMs = 0;
    let rulesStarted = false;
    const flush = () => {
      if (agents.size > 0) groups.push({ agents, disallow, allow, crawlDelayMs });
      agents = new Set();
      disallow = [];
      allow = [];
      crawlDelayMs = 0;
      rulesStarted = false;
    };
    // Lone-CR files are one line under a \r?\n split and lose every
    // rule, so all three line endings split.
    for (const line of body.split(/\r\n|\r|\n/)) {
      let t = line.trim();
      if (!t) continue;
      if (t.startsWith("#")) continue;
      // A trailing comment ("Disallow: /private/ # keep out") is not part
      // of the rule value; strip it before matching.
      const hash = t.indexOf("#");
      if (hash >= 0) t = t.slice(0, hash).trim();
      if (!t) continue;
      const ua = t.match(/^user-agent:\s*(.+)$/i);
      if (ua) {
        if (rulesStarted) flush();
        const agent = (ua[1] ?? "").trim().toLowerCase().split(/[\s/]/)[0];
        if (agent) agents.add(agent);
        continue;
      }
      // An empty Disallow or Allow is the standard "allow everything"
      // spelling. It adds no rule but it does start the rule block, so
      // the next user-agent line opens a new group instead of merging.
      const dis = t.match(/^disallow:\s*(\S+)?/i);
      if (dis) {
        rulesStarted = true;
        if (dis[1]) disallow.push(dis[1]);
        continue;
      }
      const allowMatch = t.match(/^allow:\s*(\S+)?/i);
      if (allowMatch) {
        rulesStarted = true;
        if (allowMatch[1]) allow.push(allowMatch[1]);
        continue;
      }
      const delay = t.match(/^crawl-delay:\s*([0-9]+(?:\.[0-9]+)?)/i);
      if (delay) {
        rulesStarted = true;
        const seconds = Number(delay[1]);
        if (Number.isFinite(seconds)) {
          crawlDelayMs = Math.max(crawlDelayMs, seconds * 1000);
        }
        continue;
      }
      // Any other directive (sitemap, ...) also means the current
      // group's rule block has started.
      if (t.includes(":")) rulesStarted = true;
    }
    flush();
    // RFC 9309 section 2.2.1: groups naming our own agent govern; the
    // "*" groups are used only when no group matches our token.
    const own = groups.filter((g) => g.agents.has("quarrybot"));
    const chosen = own.length > 0 ? own : groups.filter((g) => g.agents.has("*"));
    const r = new Robots();
    for (const g of chosen) {
      for (const pattern of g.disallow) r.addRule(encodeRobotsPattern(pattern), false);
      for (const pattern of g.allow) r.addRule(encodeRobotsPattern(pattern), true);
      r.crawlDelayMs = Math.max(r.crawlDelayMs, g.crawlDelayMs);
    }
    const byLengthDesc = (a: string, b: string) => b.length - a.length;
    r.disallowWildcards.sort(byLengthDesc);
    r.allowWildcards.sort(byLengthDesc);
    return r;
  }

  static async load(origin: string, opts: RobotsLoadOptions = {}): Promise<Robots> {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return Robots.disallowAll(`invalid robots origin: ${origin}`);
    }
    if (
      (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
      originUrl.username ||
      originUrl.password
    ) {
      return Robots.disallowAll(`invalid robots origin: ${origin}`);
    }
    // Redirects are followed manually, at most five hops, and only to
    // the same origin. The default fetch redirect handling would let
    // an allowlisted origin (or an open redirect on it) send this
    // machine to a loopback or link-local address, and would let a
    // foreign host's rules govern this origin. A cross-origin or
    // downgrade redirect is treated as unreachable: disallow-all.
    let current = new URL("/robots.txt", originUrl.origin).toString();
    for (let hop = 0; hop <= 5; hop++) {
      let res: Response;
      const release = opts.reserveStart ? await opts.reserveStart() : () => {};
      try {
        const pending = fetch(current, {
          headers: { "user-agent": USER_AGENT },
          signal: AbortSignal.timeout(10000),
          redirect: "manual",
        });
        release();
        res = await pending;
      } catch (e) {
        release();
        // A network failure is "unreachable" under RFC 9309 section
        // 2.3.1.3: complete disallow, not allow-all (Q-ADV-3).
        return Robots.disallowAll(
          `robots.txt unreachable (${e instanceof Error ? e.message : String(e)}), disallowing all`,
        );
      }
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location || hop === 5) {
          return Robots.disallowAll("robots.txt redirect chain did not resolve, disallowing all");
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return Robots.disallowAll("robots.txt redirect target is not a URL, disallowing all");
        }
        if (next.origin !== originUrl.origin || next.username || next.password) {
          return Robots.disallowAll(
            `robots.txt redirected to a different origin (${next.origin}), disallowing all`,
          );
        }
        next.hash = "";
        current = next.toString();
        continue;
      }
      // RFC 9309 section 2.3.1.3: a 4xx robots.txt means no restrictions
      // (everything allowed), but a 5xx response means the crawler must
      // assume complete disallow for the origin (Q-ADV-3). Any other
      // status class is not a usable robots file either.
      if (res.status >= 500 && res.status <= 599) {
        await res.body?.cancel().catch(() => {});
        return Robots.disallowAll(`robots.txt returned ${res.status}, disallowing all`);
      }
      if (res.status >= 400 && res.status <= 499) {
        await res.body?.cancel().catch(() => {});
        const r = new Robots();
        r.outcome = `robots.txt returned ${res.status}, no restrictions`;
        return r;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return Robots.disallowAll(`robots.txt returned ${res.status}, disallowing all`);
      }
      // RFC 9309: parse at least the first 500 KiB of an oversized file
      // instead of ignoring it and allowing everything. A truncated
      // prefix drops its final partial line so a cut rule cannot
      // broaden or narrow what the site wrote.
      const body = await readBodyPrefix(
        res,
        MAX_ROBOTS_BYTES,
        charsetOf(res.headers.get("content-type")),
      );
      return Robots.parse(body);
    }
    return Robots.disallowAll("robots.txt redirect chain did not resolve, disallowing all");
  }

  allows(url: string): boolean {
    const cached = this.cache.get(url);
    if (cached !== undefined) return cached;
    // RFC 9309 matching is over the path-and-query, not the path alone:
    // a rule like "Disallow: /*?print=" only makes sense against the
    // query string (Q-ADV-4). Both sides are percent-encoded and
    // normalised the same way.
    const u = new URL(url);
    // Normalisation strips the trailing slash from directory URLs, so
    // /docs would slip past a Disallow: /docs/ rule and then redirect
    // into the disallowed directory. The slash form is checked too.
    const targets = [canonicaliseRobotsTarget(u.pathname + u.search)];
    if (!u.pathname.endsWith("/")) {
      targets.push(canonicaliseRobotsTarget(u.pathname + "/" + u.search));
    }
    // An Allow at least as long as every Disallow settles it early.
    // Otherwise the disallow scan only needs matches that beat the
    // allow, because ties go to Allow.
    const longestAllow = this.longestMatch(
      targets,
      this.allowLiterals,
      this.allowExact,
      this.allowWildcards,
      -1,
    );
    let result: boolean;
    if (longestAllow >= this.maxDisallowLength) {
      result = true;
    } else {
      const longestDisallow = this.longestMatch(
        targets,
        this.disallowLiterals,
        this.disallowExact,
        this.disallowWildcards,
        longestAllow,
      );
      result = longestDisallow <= longestAllow;
    }
    if (this.cache.size >= 10000) this.cache.clear();
    this.cache.set(url, result);
    return result;
  }
}

// Hard byte caps, enforced while streaming so an oversized body is aborted
// instead of fully buffered in memory first.
export const MAX_PAGE_BYTES = 3_000_000;
export const MAX_ROBOTS_BYTES = 512_000; // robots.txt files are tiny; 512 KB is generous

export function charsetOf(contentType: string | null): string | undefined {
  if (!contentType) return undefined;
  const m = contentType.match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m?.[1];
}

function decodeBytes(bytes: Uint8Array, charset: string | undefined): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // An unknown charset label falls back to UTF-8 below.
    }
  }
  // No declared charset: an HTML meta charset in the first bytes is
  // the page's own declaration and beats guessing UTF-8.
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const meta = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);
  if (meta?.[1]) {
    try {
      return new TextDecoder(meta[1]).decode(bytes);
    } catch {
      // fall through to UTF-8
    }
  }
  return new TextDecoder().decode(bytes);
}

// Read a response body with a hard byte cap. Returns null when the body is
// over the cap (including when the content-length header already proves it).
export async function readBodyCapped(
  res: Response,
  maxBytes: number,
  charset?: string,
): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return decodeBytes(bytes, charset);
}

// Read at most maxBytes of a body and return that prefix, cancelling the
// rest. Used for robots.txt, where the rules at the top of an oversized
// file still govern. When the body is truncated, the final partial line
// is dropped: half a rule is not a rule the site wrote.
export async function readBodyPrefix(
  res: Response,
  maxBytes: number,
  charset?: string,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  let text = decodeBytes(bytes, charset);
  if (truncated) {
    const cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
    text = cut >= 0 ? text.slice(0, cut + 1) : "";
  }
  return text;
}

// The allowlist check for followed URLs, by parsed origin and path
// segments rather than string prefix: the MDN prefix
// ".../en-US/docs/Web" also string-matches the sibling trees
// ".../docs/WebAssembly" and ".../docs/WebGL", and an encoded
// separator can string-match while serving outside the tree. Segment
// comparison plus the dangerous-segment rejection covers both. The
// prefix directory itself, in slash-less normalised form, is inside
// the prefix: seeds such as nodejs.org/api/ normalise to .../api and
// redirect back to .../api/, and that redirect must not be rejected.
export function withinAllowedPrefix(url: string, prefix: string): boolean {
  let u: URL;
  let p: URL;
  try {
    u = new URL(url);
    p = new URL(prefix);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (p.protocol !== "http:" && p.protocol !== "https:") return false;
  if (u.username || u.password || p.username || p.password) return false;
  if (u.origin !== p.origin) return false;
  if (hasDangerousPath(u.pathname) || hasDangerousPath(p.pathname)) return false;
  if (p.search) return url === prefix;
  const segments = (pathname: string) =>
    pathname.split("/").filter((s, i, all) => !(s === "" && (i === 0 || i === all.length - 1)));
  const prefixSegments = segments(p.pathname).map(normaliseEscapes);
  const urlSegments = segments(u.pathname).map(normaliseEscapes);
  if (urlSegments.length < prefixSegments.length) return false;
  return prefixSegments.every((seg, i) => urlSegments[i] === seg);
}

export interface Source {
  name: string;
  seed: string;
  allowedPrefix: string; // only URLs inside this prefix are followed
  maxPages: number;
}

export interface CrawlHooks {
  alreadyHave?: Set<string>; // URLs from a previous run to skip (resume)
  onPage?: (page: CrawledPage) => void;
  onProgress?: (source: string, fetched: number, queued: number, attempts: number) => void;
}

export interface CrawlOptions {
  delayMs?: number;
  concurrency?: number;
}

// Validate a source and crawl options before any request is made. The
// seed must sit inside the allowlist (a seed outside it was fetched
// and stored, voiding the Source contract), the prefix must be a plain
// http(s) tree with no credentials or query, and the numeric options
// must be usable: concurrency 0 silently fetched nothing, maxPages
// NaN made every budget comparison false and crawled without bound,
// and a negative or NaN delay disabled politeness.
export function validateSource(source: Source, opts: CrawlOptions = {}): void {
  if (!source || typeof source.name !== "string" || !source.name.trim()) {
    throw new Error("source name must be a non-empty string");
  }
  if (!Number.isInteger(source.maxPages) || source.maxPages <= 0) {
    throw new Error(`source ${source.name}: maxPages must be a positive integer`);
  }
  const delayMs = opts.delayMs ?? 200;
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 600_000) {
    throw new Error(`source ${source.name}: delayMs must be finite and between 0 and 600000`);
  }
  const concurrency = opts.concurrency ?? 2;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error(`source ${source.name}: concurrency must be an integer between 1 and 64`);
  }
  let prefix: URL;
  try {
    prefix = new URL(source.allowedPrefix);
  } catch {
    throw new Error(`source ${source.name}: bad allowedPrefix URL: ${source.allowedPrefix}`);
  }
  if (
    (prefix.protocol !== "http:" && prefix.protocol !== "https:") ||
    prefix.username ||
    prefix.password ||
    prefix.search ||
    prefix.hash ||
    hasDangerousPath(prefix.pathname)
  ) {
    throw new Error(
      `source ${source.name}: allowedPrefix must be an http(s) path prefix with no credentials, query or encoded separators: ${source.allowedPrefix}`,
    );
  }
  const seed = normalizeUrl(source.seed);
  if (!seed) throw new Error(`bad seed URL: ${source.seed}`);
  if (!withinAllowedPrefix(seed, source.allowedPrefix)) {
    throw new Error(
      `source ${source.name}: seed ${source.seed} is outside the allowed prefix ${source.allowedPrefix}`,
    );
  }
}

// Binary and media extensions are never documentation pages. Text
// formats a documentation page can legitimately be served under
// (.json, .xml, .js, .css) are not listed: the content-type check
// decides those, so an HTML page at such a URL is still crawled.
const SKIP_EXT =
  /\.(png|jpe?g|svg|gif|webp|ico|avif|bmp|tiff?|pdf|zip|tar|gz|bz2|xz|7z|rar|exe|dmg|msi|deb|rpm|iso|bin|wasm|mp4|webm|mov|avi|mkv|mp3|wav|ogg|flac|woff2?|ttf|otf|eot|swf|epub|mobi|docx?|xlsx?|pptx?|odt|txt|md|rss)$/i;

// Retry-After as seconds or an HTTP date, capped. Exported for tests.
export function parseRetryAfterMs(header: string | null, now = Date.now()): number {
  if (!header) return 1000;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    return Math.max(0, Math.min(at - now, MAX_RETRY_AFTER_MS));
  }
  return 1000;
}

function metaRobotsDirectives(html: string, header: string | null): Set<string> {
  const directives = new Set<string>();
  const add = (value: string) => {
    for (const token of value.toLowerCase().split(/[\s,]+/)) {
      if (token) directives.add(token);
    }
  };
  if (header) {
    // X-Robots-Tag may be scoped: "quarrybot: noindex" or bare.
    for (const part of header.split(",")) {
      const scoped = part.match(/^\s*([a-z0-9_-]+)\s*:\s*(.+)$/i);
      if (scoped && scoped[2] && !/^\d+$/.test(scoped[2].trim())) {
        if ((scoped[1] ?? "").toLowerCase() === "quarrybot") add(scoped[2]);
      } else {
        add(part);
      }
    }
  }
  for (const tag of html.match(/<meta\s[^>]*>/gi) ?? []) {
    const name = tag.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const agent = (name?.[1] ?? name?.[2] ?? name?.[3] ?? "").toLowerCase();
    if (agent !== "robots" && agent !== "quarrybot") continue;
    const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const value = content?.[1] ?? content?.[2] ?? content?.[3];
    if (value) add(value);
  }
  return directives;
}

function baseHrefOf(html: string, pageBase: string): string {
  const m = html.match(/<base\s[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const href = m?.[1] ?? m?.[2] ?? m?.[3];
  if (!href) return pageBase;
  try {
    const u = new URL(href.replace(/&amp;/gi, "&"), pageBase);
    if (u.protocol !== "http:" && u.protocol !== "https:") return pageBase;
    u.username = "";
    u.password = "";
    u.hash = "";
    return u.toString();
  } catch {
    return pageBase;
  }
}

function canonicalOf(html: string, pageBase: string): string | null {
  for (const tag of html.match(/<link\s[^>]*>/gi) ?? []) {
    const rel = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relValue = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "").toLowerCase();
    if (!relValue.split(/\s+/).includes("canonical")) continue;
    const href = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const value = href?.[1] ?? href?.[2] ?? href?.[3];
    if (!value) return null;
    try {
      return new URL(value.replace(/&amp;/gi, "&"), pageBase).toString();
    } catch {
      return null;
    }
  }
  return null;
}

type FetchOutcome =
  | { kind: "page"; body: string; finalUrl: string; baseUrl: string; robotsHeader: string | null }
  | { kind: "skip" }
  | { kind: "budget" }
  | { kind: "rate-limited"; status: number; retryAfterMs: number };

export async function crawlSource(
  source: Source,
  hooks: CrawlHooks = {},
  opts: CrawlOptions = {},
): Promise<number> {
  validateSource(source, opts);
  const baseDelayMs = opts.delayMs ?? 200;
  const concurrency = opts.concurrency ?? 2;
  const seed = normalizeUrl(source.seed) as string;
  const origin = new URL(seed).origin;
  // Resume state for this source only: the caller's set spans every
  // source, and using its whole size to bound this source's queue let
  // the queue grow by the entire corpus per source.
  const alreadyHave = new Set(
    [...(hooks.alreadyHave ?? [])].filter((u) => withinAllowedPrefix(u, source.allowedPrefix)),
  );

  let effectiveDelayMs = baseDelayMs;
  let pauseUntil = 0;
  let lastStart = 0;
  let stop = false;
  let hookError: Error | null = null;
  // Request starts are reserved one at a time through this chain. Reading
  // lastStart, sleeping, then writing it let two workers starting together
  // sleep the same amount and start together, breaking the spacing. The
  // gate is held until the fetch actually starts (the caller releases
  // it), and every HTTP request goes through it: robots hops, page hops
  // and retries alike, not only the first hop of each queued URL.
  let startGate: Promise<void> = Promise.resolve();
  async function reserveStart(): Promise<() => void> {
    const previous = startGate;
    let release: () => void = () => {};
    startGate = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    // Wait in slices so a stopped source does not sit out a long
    // rate-limit pause before it can settle.
    for (;;) {
      if (stop) break;
      const wait = Math.max(lastStart + effectiveDelayMs, pauseUntil) - Date.now();
      if (wait <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(wait, 250)));
    }
    lastStart = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lastStart = Date.now();
      release();
    };
  }

  const robots = await Robots.load(origin, { reserveStart });
  if (robots.crawlDelayMs > 0) {
    const honoured = Math.min(robots.crawlDelayMs, MAX_CRAWL_DELAY_MS);
    if (honoured > effectiveDelayMs) {
      effectiveDelayMs = honoured;
      console.log(
        `crawl: ${source.name}: robots.txt crawl-delay sets the request delay to ${effectiveDelayMs}ms` +
          (robots.crawlDelayMs > MAX_CRAWL_DELAY_MS
            ? ` (capped from ${robots.crawlDelayMs}ms)`
            : ""),
      );
    }
  }
  if (robots.outcome !== "parsed") {
    console.log(`crawl: ${source.name}: ${robots.outcome}`);
  }
  if (!robots.allows(seed)) {
    console.log(
      `crawl: ${source.name}: seed ${seed} is disallowed by robots.txt (${robots.outcome}), fetching nothing`,
    );
    return 0;
  }

  const seen = new Set<string>([seed]);
  // The raw (pre-normalisation) form of each queued URL, kept because
  // normalisation strips the trailing slash that relative-link
  // resolution needs (see linkBase). Dedupe and fetching always use the
  // normalised form; the raw form is only the resolution base.
  const rawForms = new Map<string, string>([[seed, source.seed]]);
  // Final (post-redirect) URLs already stored in this crawl: two queued
  // URLs can redirect to the same page, and only the first may count.
  const storedFinals = new Set<string>();
  const queue: string[] = [seed];
  let fetched = 0;
  let reservedFetches = 0;
  // The maxPages budget counts HTTP requests for pages not already
  // stored: every redirect hop and every retry spends it, so a hub of
  // redirecting URLs cannot multiply the request count past the cap.
  // Traversing already-stored pages on a resumed crawl has its own
  // bounded budget, sized by this source's stored pages, so a resume
  // is bounded too without spending the new-page budget.
  let attempts = 0;
  let traversalRequests = 0;
  const traversalCap = Math.max(1, alreadyHave.size) * 12;
  let requests = 0;
  let skippedRobots = 0;
  let skippedStub = 0;
  let httpErrors = 0;
  let fetchFailures = 0;
  let rateLimitHits = 0;
  const rateLimitRetries = new Map<string, number>();
  let progressHook: CrawlHooks["onProgress"] = hooks.onProgress;

  // Spend one request from the right budget, synchronously, before the
  // request is made. False means the budget is spent and no request
  // may be issued.
  function spendRequest(isStored: boolean): boolean {
    if (isStored) {
      if (traversalRequests >= traversalCap) return false;
      traversalRequests++;
    } else {
      if (attempts >= source.maxPages) return false;
      attempts++;
    }
    requests++;
    return true;
  }

  async function fetchOne(url: string): Promise<void> {
    const isStored = alreadyHave.has(url);
    // Fetch with redirects followed manually: every hop is revalidated
    // against the source allowlist prefix and robots.txt, spaced by
    // the start gate and counted against the budget, so a redirect can
    // never pull content from outside the allowed tree or past the
    // cap. Returns a skip for a definitive refusal (bad status, bad
    // redirect target, wrong type, oversized body); network errors
    // throw so the caller can retry them once.
    const MAX_REDIRECT_HOPS = 5;
    async function fetchValidated(start: string): Promise<FetchOutcome> {
      let current = start;
      // The raw form of the URL being fetched, tracked in parallel:
      // redirect targets are recorded before normalisation strips a
      // directory's trailing slash, so the final page's links can
      // resolve against the directory they actually live in.
      let currentRaw = rawForms.get(start) ?? start;
      // The URL actually fetched. It starts as the normalised form, but a
      // redirect target is fetched as given: normalisation strips the
      // trailing slash from a directory URL, and fetching the slash-less
      // form again would only redirect to the same slash form forever
      // (nodejs.org/api and typescriptlang.org/docs both do this).
      let fetchCurrent = start;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!robots.allows(current)) {
          skippedRobots++;
          return { kind: "skip" };
        }
        if (!spendRequest(isStored)) return { kind: "budget" };
        const releaseStart = await reserveStart();
        if (stop) {
          releaseStart();
          return { kind: "skip" };
        }
        let res: Response;
        try {
          const pending = fetch(fetchCurrent, {
            headers: { "user-agent": USER_AGENT },
            signal: AbortSignal.timeout(20000),
            redirect: "manual",
          });
          releaseStart();
          res = await pending;
        } catch (e) {
          releaseStart();
          throw e;
        }
        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get("location");
          await res.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECT_HOPS) return { kind: "skip" };
          let nextRaw: string;
          try {
            nextRaw = new URL(location, currentRaw).toString();
          } catch {
            return { kind: "skip" };
          }
          const next = normalizeUrl(nextRaw);
          // normalizeUrl already restricts to http/https and rejects
          // credentials and encoded separators; the target must also
          // still live under the allowed prefix.
          if (!next || !withinAllowedPrefix(next, source.allowedPrefix)) {
            return { kind: "skip" };
          }
          current = next;
          currentRaw = nextRaw;
          const fetchUrl = new URL(nextRaw);
          fetchUrl.hash = "";
          fetchCurrent = fetchUrl.toString();
          continue;
        }
        if (res.status === 429 || res.status === 503) {
          const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
          await res.body?.cancel().catch(() => {});
          return { kind: "rate-limited", status: res.status, retryAfterMs };
        }
        if (!res.ok) {
          httpErrors++;
          await res.body?.cancel().catch(() => {});
          return { kind: "skip" };
        }
        const contentType = res.headers.get("content-type") ?? "";
        const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
        if (mediaType && mediaType !== "text/html" && mediaType !== "application/xhtml+xml") {
          await res.body?.cancel().catch(() => {});
          return { kind: "skip" };
        }
        const body = await readBodyCapped(res, MAX_PAGE_BYTES, charsetOf(contentType));
        if (body === null) return { kind: "skip" }; // over the size cap
        // A missing content-type is not proof of HTML: sniff the start
        // of the body instead of skipping real pages or storing binary.
        if (!mediaType && !/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(body)) {
          return { kind: "skip" };
        }
        return {
          kind: "page",
          body,
          finalUrl: current,
          baseUrl: linkBase(currentRaw),
          robotsHeader: res.headers.get("x-robots-tag"),
        };
      }
      return { kind: "skip" };
    }

    let result: FetchOutcome | null = null;
    // One retry on a transient failure: a single dropped seed fetch would
    // otherwise silently zero out a whole source. The retry is spaced
    // and counted like any other request.
    for (let attempt = 0; attempt < 2 && result === null; attempt++) {
      try {
        result = await fetchValidated(url);
      } catch (e) {
        if (attempt === 1) {
          fetchFailures++;
          // A failure the retry could not fix must be diagnosable: log
          // the URL and the cause instead of vanishing into a count.
          console.error(
            `crawl: fetch failed for ${url}: ${e instanceof Error ? e.message : String(e)}`,
          );
          return;
        }
        // No budget for a retry means no retry, without waiting first.
        const budgetLeft = isStored
          ? traversalRequests < traversalCap
          : attempts < source.maxPages;
        if (!budgetLeft) {
          fetchFailures++;
          console.error(
            `crawl: fetch failed for ${url}: ${e instanceof Error ? e.message : String(e)} (no request budget left to retry)`,
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (result === null || result.kind === "skip" || result.kind === "budget") return;
    if (result.kind === "rate-limited") {
      // The host asked us to slow down or stop: pause every worker's
      // next start, requeue this URL a bounded number of times, and
      // stop the source after repeated refusals instead of hammering.
      rateLimitHits++;
      pauseUntil = Math.max(pauseUntil, Date.now() + result.retryAfterMs);
      const retries = rateLimitRetries.get(url) ?? 0;
      console.log(
        `crawl: ${source.name}: ${result.status} for ${url}, pausing ${result.retryAfterMs}ms before the next request`,
      );
      if (rateLimitHits >= 3 || retries >= 2) {
        console.log(
          `crawl: ${source.name}: repeated ${result.status} responses, stopping this source`,
        );
        stop = true;
        return;
      }
      rateLimitRetries.set(url, retries + 1);
      queue.unshift(url);
      return;
    }

    const { body: html, finalUrl, baseUrl, robotsHeader } = result;
    const directives = metaRobotsDirectives(html, robotsHeader);
    const noindex = directives.has("noindex") || directives.has("none");
    const nofollow = directives.has("nofollow") || directives.has("none");
    // Links resolve against the final URL after redirects, in its raw
    // directory form, honouring a <base href> when the page declares
    // one. Extraction is guarded: one malformed page must be skipped,
    // never abort the whole crawl.
    const extractBase = baseHrefOf(html, baseUrl);
    let extracted;
    try {
      extracted = extractPage(html, extractBase);
    } catch (e) {
      console.error(
        `crawl: extraction failed for ${finalUrl}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    const { title, headings, text, links, sections } = extracted;

    // Enqueue links before any store decision: a low-text hub or seed
    // still leads somewhere, and gating traversal on the stub check
    // zeroed whole crawls. The stub check gates storing only.
    if (!nofollow && !stop) {
      const candidates = [...links];
      const canonical = canonicalOf(html, extractBase);
      if (canonical) candidates.push(canonical);
      for (const link of candidates) {
        const n = normalizeUrl(link);
        if (!n || seen.has(n) || n === finalUrl) continue;
        if (!withinAllowedPrefix(n, source.allowedPrefix)) continue;
        if (SKIP_EXT.test(new URL(n).pathname)) continue;
        // Robots-disallowed links are never enqueued: filling the
        // queue with them starved valid links behind them.
        if (!robots.allows(n)) {
          skippedRobots++;
          continue;
        }
        // Bound queue and seen growth to the budget, but keep scanning
        // past the bound for already-stored bridge pages on a resumed
        // crawl instead of breaking at the first link over it.
        const bound = source.maxPages + alreadyHave.size;
        if (seen.size >= bound && !alreadyHave.has(n)) continue;
        seen.add(n);
        // Remember the raw resolved form (a directory link keeps its
        // trailing slash here) as this URL's link-resolution base.
        if (!rawForms.has(n)) rawForms.set(n, link);
        // Enqueued either way: pages already stored are still traversed so
        // the crawl can reach deeper pages through them.
        queue.push(n);
      }
    }

    if (text.length < 200) {
      skippedStub++;
      return; // a stub or redirect shell, not a document
    }
    if (noindex) return;
    // Redirect aliasing: another queued URL already landed on this final
    // URL in this crawl. Do not count or store the same page twice.
    if (storedFinals.has(finalUrl)) return;
    storedFinals.add(finalUrl);
    seen.add(finalUrl);
    // On a resumed run, pages already stored are traversed for their links
    // but not stored twice and do not count as fetched. Pages are stored
    // under their final validated URL (after any redirects), not the
    // originally queued one. A stored URL redirecting to a new final
    // page spends new-page budget and a fetched slot before storing,
    // so the cap cannot be exceeded by concurrent redirects.
    if (!alreadyHave.has(finalUrl)) {
      if (hookError) return;
      if (fetched + reservedFetches >= source.maxPages) return;
      if (isStored) {
        if (attempts >= source.maxPages) return;
        attempts++;
      }
      reservedFetches++;
      try {
        hooks.onPage?.({ url: finalUrl, source: source.name, title, headings, text, sections });
      } catch (e) {
        // A hook failure (disk full on append) stops the source
        // cleanly: workers settle, then the error surfaces once. The
        // page is not counted, because it was not stored.
        stop = true;
        hookError = new Error(
          `crawl: storing ${finalUrl} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
        throw hookError;
      } finally {
        reservedFetches--;
      }
      fetched++;
    }
    if (progressHook) {
      try {
        progressHook(source.name, fetched, queue.length, attempts);
      } catch (e) {
        // A progress logger must not kill the crawl after the page was
        // stored; disable it and carry on.
        console.error(
          `crawl: progress hook failed and was disabled: ${e instanceof Error ? e.message : String(e)}`,
        );
        progressHook = undefined;
      }
    }
  }

  // Small worker pool sharing the queue; the per-host start delay above is
  // enforced across all workers, so politeness holds under concurrency.
  // A worker that finds the queue momentarily empty waits while a sibling
  // fetch is still in flight, because that fetch may enqueue more links.
  // It exits only when the queue is empty AND nothing is in flight (so no
  // new links can arrive), when the page budget is spent, or when the
  // source was stopped by a hook failure or repeated rate limiting.
  let inFlight = 0;
  async function worker(): Promise<void> {
    for (;;) {
      if (stop) return;
      if (fetched + reservedFetches >= source.maxPages) return;
      const url = queue.shift();
      if (url === undefined) {
        if (inFlight === 0) return;
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      // New-page budget spent: drop this URL, but keep scanning the queue
      // for stored pages whose links may still lead somewhere new. The
      // in-flight check above ends the crawl once nothing can arrive.
      if (!alreadyHave.has(url) && attempts >= source.maxPages) {
        if (inFlight === 0 && !queue.some((u) => alreadyHave.has(u))) return;
        continue;
      }
      if (!robots.allows(url)) {
        skippedRobots++;
        continue;
      }
      inFlight++;
      try {
        await fetchOne(url);
      } catch {
        // Hook failures set stop and hookError inside fetchOne; the
        // worker settles here so no sibling keeps writing in the
        // background after the crawl has reported failure.
        if (!hookError) stop = true;
      } finally {
        inFlight--;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  console.log(
    `crawl: ${source.name}: ${fetched} new pages, ${attempts} new-page requests, ` +
      `${requests} page requests in total, ${skippedRobots} robots-skipped, ` +
      `${skippedStub} stubs, ${httpErrors} HTTP errors, ${fetchFailures} fetch failures` +
      (rateLimitHits ? `, ${rateLimitHits} rate-limit responses` : ""),
  );
  if (hookError) throw hookError;
  return fetched;
}
