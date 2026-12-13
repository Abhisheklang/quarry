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

// The base a page's relative links resolve against (K2). Normalisation
// strips the trailing slash from directory URLs (".../api/" becomes
// ".../api"), and resolving "assert.html" against the slash-less form
// drops the last segment and leaves the docs tree. So link resolution
// uses the raw, pre-normalisation URL: a path already ending in "/" is
// its own directory base; a slash-less path whose last segment carries
// no file extension is a directory served without its slash, so the
// slash goes back on; a file path stays as-is and URL resolution drops
// its last segment as usual.
export function linkBase(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.pathname.endsWith("/")) return u.toString();
    const last = u.pathname.slice(u.pathname.lastIndexOf("/") + 1);
    if (!last.includes(".")) {
      u.pathname += "/";
      return u.toString();
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
      if (key.startsWith("utm_") || key === "ref" || key === "source") {
        u.searchParams.delete(key);
      }
    }
    let s = u.toString();
    if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
    return s;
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
// URL pathname and search are serialised percent-encoded). Existing
// percent escapes in the pattern are normalised to uppercase hex so a
// pattern written as /caf%c3%a9/ and one written as /café/ both compare
// equal against /caf%C3%A9/ (Q-ADV-4).
function encodeRobotsPattern(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i);
    if (ch === "%" && /^[0-9a-fA-F]{2}$/.test(pattern.slice(i + 1, i + 3))) {
      out += "%" + pattern.slice(i + 1, i + 3).toUpperCase();
      i += 2;
      continue;
    }
    if (ch.charCodeAt(0) > 0x7f) {
      for (const byte of new TextEncoder().encode(ch)) {
        out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
      continue;
    }
    out += ch;
  }
  return out;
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

export class Robots {
  private disallow: string[] = [];
  private allow: string[] = [];

  // A robots set that disallows every path: the pattern "/" prefix-matches
  // all paths, so allows() returns false for everything.
  static disallowAll(): Robots {
    const r = new Robots();
    r.disallow.push("/");
    return r;
  }

  static parse(body: string): Robots {
    // Parse into groups first: a group can name several agents on
    // consecutive user-agent lines that share one rule block, and it ends
    // at a blank line or at a user-agent line that appears after rules
    // have already started. Group selection happens after the whole file
    // is read, because specificity (Q-ADV-2) is a whole-file decision.
    interface Group {
      agents: Set<string>;
      disallow: string[];
      allow: string[];
    }
    const groups: Group[] = [];
    let agents = new Set<string>();
    let disallow: string[] = [];
    let allow: string[] = [];
    let rulesStarted = false;
    const flush = () => {
      if (agents.size > 0) groups.push({ agents, disallow, allow });
      agents = new Set();
      disallow = [];
      allow = [];
      rulesStarted = false;
    };
    for (const line of body.split(/\r?\n/)) {
      let t = line.trim();
      if (!t) {
        flush();
        continue;
      }
      if (t.startsWith("#")) continue;
      // A trailing comment ("Disallow: /private/ # keep out") is not part
      // of the rule value; strip it before matching.
      const hash = t.indexOf("#");
      if (hash >= 0) t = t.slice(0, hash).trim();
      if (!t) continue;
      const ua = t.match(/^user-agent:\s*(.+)$/i);
      if (ua) {
        if (rulesStarted) flush();
        const agent = ua[1];
        if (agent) agents.add(agent.trim().toLowerCase());
        continue;
      }
      const dis = t.match(/^disallow:\s*(\S+)/i);
      if (dis) {
        rulesStarted = true;
        if (dis[1]) disallow.push(dis[1]);
        continue;
      }
      const allowMatch = t.match(/^allow:\s*(\S+)/i);
      if (allowMatch) {
        rulesStarted = true;
        if (allowMatch[1]) allow.push(allowMatch[1]);
        continue;
      }
      // Any other directive (crawl-delay, sitemap, ...) also means the
      // current group's rule block has started.
      if (t.includes(":")) rulesStarted = true;
    }
    flush();
    // RFC 9309 section 2.2.1: groups naming our own agent govern; the
    // "*" groups are used only when no group matches our token.
    const own = groups.filter((g) => g.agents.has("quarrybot"));
    const chosen = own.length > 0 ? own : groups.filter((g) => g.agents.has("*"));
    const r = new Robots();
    for (const g of chosen) {
      r.disallow.push(...g.disallow);
      r.allow.push(...g.allow);
    }
    return r;
  }

  static async load(origin: string): Promise<Robots> {
    try {
      const res = await fetch(`${origin}/robots.txt`, {
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(10000),
      });
      // RFC 9309 section 2.3.1.3: a 4xx robots.txt means no restrictions
      // (everything allowed), but a 5xx response means the crawler must
      // assume complete disallow for the origin (Q-ADV-3).
      if (res.status >= 500 && res.status <= 599) return Robots.disallowAll();
      if (!res.ok) return new Robots(); // no robots file: everything allowed
      // RFC 9309: parse at least the first 500 KiB of an oversized file
      // instead of ignoring it and allowing everything.
      const body = await readBodyPrefix(res, MAX_ROBOTS_BYTES);
      return Robots.parse(body);
    } catch {
      // A network failure is "unreachable" under the same RFC section:
      // complete disallow, not allow-all (Q-ADV-3).
      return Robots.disallowAll();
    }
  }

  allows(url: string): boolean {
    // RFC 9309 matching is over the path-and-query, not the path alone:
    // a rule like "Disallow: /*?print=" only makes sense against the
    // query string (Q-ADV-4). Both sides are percent-encoded.
    const u = new URL(url);
    const target = u.pathname + u.search;
    let longestDisallow = -1;
    let longestAllow = -1;
    for (const d of this.disallow) {
      if (robotsPatternMatches(encodeRobotsPattern(d), target)) {
        longestDisallow = Math.max(longestDisallow, d.length);
      }
    }
    for (const a of this.allow) {
      if (robotsPatternMatches(encodeRobotsPattern(a), target)) {
        longestAllow = Math.max(longestAllow, a.length);
      }
    }
    if (longestDisallow < 0) return true;
    // Longest matching pattern wins; on a tie the Allow rule wins.
    return longestAllow >= longestDisallow;
  }
}

// Hard byte caps, enforced while streaming so an oversized body is aborted
// instead of fully buffered in memory first.
export const MAX_PAGE_BYTES = 3_000_000;
export const MAX_ROBOTS_BYTES = 512_000; // robots.txt files are tiny; 512 KB is generous

// Read a response body with a hard byte cap. Returns null when the body is
// over the cap (including when the content-length header already proves it).
export async function readBodyCapped(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  out += decoder.decode();
  return out;
}

// Read at most maxBytes of a body and return that prefix, cancelling the
// rest. Used for robots.txt, where the rules at the top of an oversized
// file still govern.
export async function readBodyPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        out += decoder.decode(value.subarray(0, maxBytes - total));
        await reader.cancel().catch(() => {});
        break;
      }
      total += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

// The allowlist check for followed URLs. A bare startsWith is not
// enough when the prefix does not end in "/": the MDN prefix
// ".../en-US/docs/Web" also string-matches the sibling trees
// ".../docs/WebAssembly" and ".../docs/WebGL", which are outside the
// declared scope. The character after the prefix must be a path
// boundary ("/", "?", or the end of the URL).
export function withinAllowedPrefix(url: string, prefix: string): boolean {
  // The prefix directory itself, in slash-less normalised form, is inside
  // the prefix: seeds such as nodejs.org/api/ normalise to .../api and
  // redirect back to .../api/, and that redirect must not be rejected.
  if (prefix.endsWith("/") && url === prefix.slice(0, -1)) return true;
  if (!url.startsWith(prefix)) return false;
  if (prefix.endsWith("/")) return true;
  const rest = url.slice(prefix.length);
  return rest === "" || rest.startsWith("/") || rest.startsWith("?");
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

const SKIP_EXT = /\.(png|jpe?g|svg|gif|webp|ico|pdf|zip|tar|gz|mp4|webm|css|js|json|xml)$/i;

export async function crawlSource(
  source: Source,
  hooks: CrawlHooks = {},
  opts: { delayMs?: number; concurrency?: number } = {},
): Promise<number> {
  const delayMs = opts.delayMs ?? 200;
  const concurrency = opts.concurrency ?? 2;
  const seed = normalizeUrl(source.seed);
  if (!seed) throw new Error(`bad seed URL: ${source.seed}`);
  const origin = new URL(seed).origin;
  const robots = await Robots.load(origin);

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
  // Every fetch attempt counts toward the maxPages budget, not only
  // successful pages: stubs, error responses and failed fetches all
  // increment attempts, and the worker loop stops at the budget.
  // The budget counts fetches of pages not already stored. On a resumed
  // crawl, stored pages are traversed for their links without spending
  // the budget again, so an interrupted crawl can still reach new pages.
  let attempts = 0;
  let lastStart = 0;
  // Request starts are reserved one at a time through this chain. Reading
  // lastStart, sleeping, then writing it let two workers starting together
  // sleep the same amount and start together, breaking the spacing.
  let startGate: Promise<void> = Promise.resolve();
  // The gate is held until the fetch actually starts (the caller releases
  // it), so even a stall between reserving and fetching cannot let the
  // next request start at the same moment.
  async function reserveStart(): Promise<() => void> {
    const previous = startGate;
    let release: () => void = () => {};
    startGate = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const wait = Math.max(0, lastStart + delayMs - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastStart = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lastStart = Date.now();
      release();
    };
  }

  async function fetchOne(url: string): Promise<void> {
    if (!hooks.alreadyHave?.has(url)) attempts++;
    const releaseStart = await reserveStart();

    let html: string | null = null;
    let finalUrl = url;
    let baseUrl = url;

    // Fetch with redirects followed manually: every hop is revalidated
    // against the source allowlist prefix, so a redirect can never pull
    // content from outside the allowed tree. Returns null for a definitive
    // skip (bad status, bad redirect target, wrong type, oversized body);
    // network errors throw so the caller can retry them once.
    const MAX_REDIRECT_HOPS = 5;
    async function fetchValidated(
      start: string,
    ): Promise<{ body: string; finalUrl: string; baseUrl: string } | null> {
      let current = start;
      // The raw form of the URL being fetched, tracked in parallel:
      // redirect targets are recorded before normalisation strips a
      // directory's trailing slash, so the final page's links can
      // resolve against the directory they actually live in (K2).
      let currentRaw = rawForms.get(start) ?? start;
      // The URL actually fetched. It starts as the normalised form, but a
      // redirect target is fetched as given: normalisation strips the
      // trailing slash from a directory URL, and fetching the slash-less
      // form again would only redirect to the same slash form forever
      // (nodejs.org/api and typescriptlang.org/docs both do this).
      let fetchCurrent = start;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        // Every hop is re-checked against robots.txt, not just the
        // originally queued URL: a redirect into a disallowed path must
        // not be fetched either.
        if (!robots.allows(current)) return null;
        const responsePromise = fetch(fetchCurrent, {
          headers: { "user-agent": USER_AGENT },
          signal: AbortSignal.timeout(20000),
          redirect: "manual",
        });
        releaseStart();
        const res = await responsePromise;
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          await res.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECT_HOPS) return null;
          let nextRaw: string;
          try {
            nextRaw = new URL(location, currentRaw).toString();
          } catch {
            return null;
          }
          const next = normalizeUrl(nextRaw);
          // normalizeUrl already restricts to http/https; the target must
          // also still live under the allowed prefix.
          if (!next || !withinAllowedPrefix(next, source.allowedPrefix)) return null;
          current = next;
          currentRaw = nextRaw;
          const fetchUrl = new URL(nextRaw);
          fetchUrl.hash = "";
          fetchUrl.username = "";
          fetchUrl.password = "";
          fetchCurrent = fetchUrl.toString();
          continue;
        }
        if (!res.ok) return null;
        const type = res.headers.get("content-type") ?? "";
        if (!type.includes("text/html")) return null;
        const body = await readBodyCapped(res, MAX_PAGE_BYTES);
        if (body === null) return null; // over the size cap
        return { body, finalUrl: current, baseUrl: linkBase(currentRaw) };
      }
      return null;
    }

    // One retry on a transient failure: a single dropped seed fetch would
    // otherwise silently zero out a whole source.
    for (let attempt = 0; attempt < 2 && html === null; attempt++) {
      try {
        const result = await fetchValidated(url);
        releaseStart();
        if (result === null) return;
        html = result.body;
        finalUrl = result.finalUrl;
        baseUrl = result.baseUrl;
      } catch (e) {
        releaseStart();
        if (attempt === 1) {
          // A failure the retry could not fix must be diagnosable: log
          // the URL and the cause instead of vanishing into a count.
          console.error(
            `crawl: fetch failed for ${url}: ${e instanceof Error ? e.message : String(e)}`,
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (html === null) return;

    // Links resolve against the FINAL url after redirects, in its raw
    // directory form (baseUrl, from linkBase): resolving "assert.html"
    // against the normalised slash-less ".../api" would drop the last
    // segment and leave the docs tree entirely (K2).
    // Extraction is guarded: one malformed page must be skipped, never
    // abort the whole crawl.
    let extracted;
    try {
      extracted = extractPage(html, baseUrl);
    } catch (e) {
      console.error(
        `crawl: extraction failed for ${finalUrl}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    const { title, headings, text, links, sections } = extracted;
    if (text.length < 200) return; // a stub or redirect shell, not a document
    // Redirect aliasing: another queued URL already landed on this final
    // URL in this crawl. Do not count or store the same page twice.
    if (storedFinals.has(finalUrl)) return;
    storedFinals.add(finalUrl);
    seen.add(finalUrl);
    // On a resumed run, pages already stored are traversed for their links
    // but not stored twice and do not count as fetched. Pages are stored
    // under their final validated URL (after any redirects), not the
    // originally queued one.
    if (!hooks.alreadyHave?.has(finalUrl)) {
      fetched++;
      hooks.onPage?.({ url: finalUrl, source: source.name, title, headings, text, sections });
    }
    hooks.onProgress?.(source.name, fetched, queue.length, attempts);

    for (const link of links) {
      // Bound queue and seen growth to the budget: once maxPages distinct
      // URLs are known, no further links are enqueued, because the
      // attempts budget could never fetch them anyway.
      if (seen.size >= source.maxPages + (hooks.alreadyHave?.size ?? 0)) break;
      const n = normalizeUrl(link);
      if (!n || seen.has(n)) continue;
      if (!withinAllowedPrefix(n, source.allowedPrefix)) continue;
      if (SKIP_EXT.test(new URL(n).pathname)) continue;
      seen.add(n);
      // Remember the raw resolved form (a directory link keeps its
      // trailing slash here) as this URL's link-resolution base (K2).
      if (!rawForms.has(n)) rawForms.set(n, link);
      // Enqueued either way: pages already stored are still traversed so
      // the crawl can reach deeper pages through them.
      queue.push(n);
    }
  }

  // Small worker pool sharing the queue; the per-host start delay above is
  // enforced across all workers, so politeness holds under concurrency.
  // A worker that finds the queue momentarily empty waits while a sibling
  // fetch is still in flight, because that fetch may enqueue more links.
  // It exits only when the queue is empty AND nothing is in flight (so no
  // new links can arrive), or when the page budget is spent. Pages already
  // stored from a previous run are still fetched to expand their links;
  // fetchOne skips storing them again.
  let inFlight = 0;
  async function worker(): Promise<void> {
    for (;;) {
      if (fetched >= source.maxPages) return;
      const url = queue.shift();
      if (url === undefined) {
        if (inFlight === 0) return;
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      // New-page budget spent: drop this URL, but keep scanning the queue
      // for stored pages whose links may still lead somewhere new. The
      // in-flight check above ends the crawl once nothing can arrive.
      if (!hooks.alreadyHave?.has(url) && attempts >= source.maxPages) {
        if (inFlight === 0 && !queue.some((u) => hooks.alreadyHave?.has(u))) return;
        continue;
      }
      if (!robots.allows(url)) continue;
      inFlight++;
      try {
        await fetchOne(url);
      } finally {
        inFlight--;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return fetched;
}
