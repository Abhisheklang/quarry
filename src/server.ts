// The Quarry web service: search page, results, JSON API and the index
// dashboard. One Node server, rendering HTML itself.
//
//   PORT=3000 HOST=127.0.0.1 QUARRY_INDEX=data/index.json node src/server.ts
//
// Environment:
//   PORT          TCP port, decimal digits only, 0-65535 (0 = ephemeral).
//                 Default 3000.
//   HOST          Bind address. Default 127.0.0.1 (this machine only).
//                 Binding beyond loopback exposes an unauthenticated
//                 search and dashboard over plain HTTP: put a TLS
//                 reverse proxy with its own access control in front.
//   QUARRY_INDEX  Path to index.json. Default data/index.json beside
//                 this project. An empty value falls back to the default.
//
// The index and the static assets are loaded once at startup. Rebuilding
// the index or replacing an asset needs a server restart to take effect.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { search, stats, type Index, type SearchOutcome } from "./engine.ts";
import { tokenize } from "./text.ts";

const DEFAULT_INDEX_PATH = fileURLToPath(new URL("../data/index.json", import.meta.url));
const INDEX_PATH = process.env.QUARRY_INDEX?.trim() || DEFAULT_INDEX_PATH;

const rawPort = process.env.PORT ?? "3000";
if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) {
  console.error(
    `Invalid PORT "${rawPort}": expected decimal digits for a port between 0 and 65535.`,
  );
  process.exit(1);
}
const PORT = Number(rawPort);
const HOST = process.env.HOST?.trim() || "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const boundToLoopback = LOOPBACK_HOSTS.has(HOST.toLowerCase());

if (!existsSync(INDEX_PATH)) {
  console.error(
    `No index at ${INDEX_PATH}. Run the crawl and the index build first:\n` +
      `  node src/crawl.ts --live && node src/build-index.ts`,
  );
  process.exit(1);
}

// ---------- index loading and validation ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// The index is a file on disk, so it can be truncated, hand-edited or
// built by an older version. Validate the element shapes the server and
// the engine actually dereference, so a malformed index fails at startup
// with the rebuild message instead of crashing per request.
function validateIndex(value: unknown): string | null {
  if (!isRecord(value)) return "index file does not have the expected shape";
  if (value.version !== 1 && value.version !== 2) {
    return "index version is missing or unsupported (expected 1 or 2)";
  }
  if (typeof value.builtAt !== "string") return "index builtAt is not a string";
  if (!Array.isArray(value.docs)) return "index docs is not an array";
  if (!isRecord(value.postings)) return "index postings is not an object";
  if (!isRecord(value.sources)) return "index sources is not an object";
  if (!isNonNegativeFinite(value.avgLen)) return "index avgLen is not a finite number";
  for (const field of ["avgTitleLen", "avgHeadingLen"] as const) {
    if (value[field] !== undefined && !isNonNegativeFinite(value[field])) {
      return `index ${field} is not a finite number`;
    }
  }
  if (value.docs.length > 0 && value.avgLen === 0) {
    return "index avgLen is zero for a non-empty index";
  }
  for (const [i, doc] of value.docs.entries()) {
    if (!isRecord(doc)) return `index docs[${i}] is not an object`;
    for (const field of ["url", "source", "title", "text"] as const) {
      if (typeof doc[field] !== "string") return `index docs[${i}].${field} is not a string`;
    }
    if (!isNonNegativeFinite(doc.len)) return `index docs[${i}].len is not a finite number`;
    for (const field of ["titleLen", "headingLen"] as const) {
      if (doc[field] !== undefined && !isNonNegativeFinite(doc[field])) {
        return `index docs[${i}].${field} is not a finite number`;
      }
    }
    if (doc.headings !== undefined && typeof doc.headings !== "string") {
      return `index docs[${i}].headings is not a string`;
    }
    if (doc.sections !== undefined) {
      if (!Array.isArray(doc.sections)) return `index docs[${i}].sections is not an array`;
      for (const [j, section] of doc.sections.entries()) {
        if (
          !isRecord(section) ||
          typeof section.id !== "string" ||
          typeof section.heading !== "string" ||
          !isNonNegativeFinite(section.offset)
        ) {
          return `index docs[${i}].sections[${j}] does not have the expected shape`;
        }
      }
    }
  }
  for (const [term, entries] of Object.entries(value.postings)) {
    if (!Array.isArray(entries)) return `index postings["${term}"] is not an array`;
    for (const entry of entries) {
      // Version 1 entries are [docId, positions]; version 2 entries are
      // [docId, titleTf, headingTf, bodyTf, bodyPositions]. An entry in
      // the other version's shape is malformed, not silently misread.
      const expectedLength = value.version === 2 ? 5 : 2;
      if (!Array.isArray(entry) || entry.length !== expectedLength) {
        return `index postings["${term}"] has a malformed entry`;
      }
      const docId: unknown = entry[0];
      const positions: unknown = entry[expectedLength - 1];
      if (
        value.version === 2 &&
        entry.slice(1, 4).some((tf) => !isNonNegativeFinite(tf))
      ) {
        return `index postings["${term}"] has malformed field frequencies`;
      }
      if (
        typeof docId !== "number" ||
        !Number.isInteger(docId) ||
        docId < 0 ||
        docId >= value.docs.length
      ) {
        return `index postings["${term}"] points at a missing document`;
      }
      if (
        !Array.isArray(positions) ||
        positions.some((p) => typeof p !== "number" || !Number.isInteger(p) || p < 0)
      ) {
        return `index postings["${term}"] has malformed positions`;
      }
    }
  }
  for (const [name, count] of Object.entries(value.sources)) {
    if (!isNonNegativeFinite(count)) return `index sources["${name}"] is not a finite number`;
  }
  return null;
}

let index: Index;
let indexSizeBytes: number;
try {
  const parsed: unknown = JSON.parse(readFileSync(INDEX_PATH, "utf-8"));
  const problem = validateIndex(parsed);
  if (problem) throw new Error(problem);
  index = parsed as Index;
  indexSizeBytes = statSync(INDEX_PATH).size;
} catch (err) {
  console.error(
    `Could not read the index at ${INDEX_PATH}: ${err instanceof Error ? err.message : String(err)}\n` +
      `Rebuild it with:\n  node src/build-index.ts`,
  );
  process.exit(1);
}
const indexSizeMb = Number((indexSizeBytes / 1_000_000).toFixed(6));
const info = stats(index);

function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

// ---------- helpers ----------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The engine marks matched words with **...** in otherwise raw text.
// Escape first, then turn marker pairs with no asterisk inside into
// <mark>, so document markup can never become HTML here.
function snippetHtml(snippet: string): string {
  return esc(snippet).replace(/\*\*([^*]+)\*\*/g, "<mark>$1</mark>");
}

function prettyUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean).map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    const shown = parts.length > 3 ? ["…", ...parts.slice(-2)] : parts;
    const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    const base = shown.length ? `${host} › ${shown.join(" › ")}` : host;
    return `${base}${u.search ? ` ${u.search}` : ""}${u.hash}`;
  } catch {
    return url;
  }
}

// Result links come from index data: only web URLs without embedded
// credentials may become hrefs, so a crafted index cannot smuggle a
// javascript: link or a credentialed URL into the results page. The
// normalised URL is returned, not the raw index string. Unsafe URLs
// render as plain text (see resultsPage), never as a dummy "#" link.
function safeHref(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

// One shared footer for every page: search, dashboard, API docs and the
// repository link, so no page has its own furniture subset.
const GITHUB_LINK = `<a class="gh-link" href="https://github.com/Abhisheklang/quarry" target="_blank" rel="noreferrer" aria-label="Quarry repository on GitHub"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" /></svg></a>`;

function siteFooter(): string {
  return `<footer><a href="/">Search</a> · <a href="/dashboard">Index dashboard</a> · <a href="/api">API</a> · ${GITHUB_LINK}</footer>`;
}

const SOURCE_NAMES = Object.keys(info.sources);

function sourceChips(active: string, q: string): string {
  const chip = (name: string, label: string) =>
    `<a class="chip${active === name ? " chip-active" : ""}" href="/search?q=${encodeURIComponent(q)}${name ? `&source=${encodeURIComponent(name)}` : ""}"${active === name ? ` aria-current="true"` : ""}>${label}</a>`;
  // The chip label is index data, not a trusted literal: escape it like
  // every other rendering of the source name (Q-ADV-8).
  return `<nav class="chips" aria-label="Filter by source">${chip("", "All")}${SOURCE_NAMES.map((s) => chip(s, esc(s))).join("")}</nav>`;
}

// One search form shape everywhere (home, results, dashboard, 404, API
// docs). Custom controls only: source filtering is chips, clearing is
// our own button, and the browser-native search clear button is hidden
// in CSS so the control looks the same in every browser.
function searchForm(id: string, q: string, source = ""): string {
  return `<form class="searchbox" action="/search" method="get" role="search" novalidate data-hint="${id}-hint">
    <input name="q" type="search" value="${esc(q)}" placeholder="Try: how do promises work" aria-label="Search query" aria-describedby="${id}-hint" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" maxlength="256">
    <button class="clear-btn" type="button" aria-label="Clear search"${q ? "" : " hidden"}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/></svg></button>
    ${source ? `<input type="hidden" name="source" value="${esc(source)}">` : ""}
    <button class="submit-btn" type="submit">Search</button>
  </form>
  <p class="search-hint" id="${id}-hint" role="status"></p>`;
}

// ---------- pages ----------

// Bar widths and result stagger delays are classes, not inline style
// attributes, so the CSP needs no 'unsafe-inline' anywhere.
const BAR_WIDTH_CLASSES = Array.from(
  { length: 101 },
  (_, i) => `.bar-w-${i}{width:${i}%}`,
).join("\n");

const CSS = `
:root{
  color-scheme:light;
  --ink:#1c1917; --muted:#57534e; --line:#d6d3d1; --paper:#faf9f7;
  --btn:#b45309; --btn-hover:#92400e; --btn-ink:#ffffff;
  --accent:#92400e; --accent-soft:#fef3c7; --mark:#fde68a; --mark-ink:#1c1917;
  --card:#ffffff; --slate-badge:#292524; --on-badge:#ffffff;
  --link:#1e3a8a; --body:#44403c; --topbar:rgba(250,249,247,.94); --focus:#92400e;
}
@media (prefers-color-scheme:dark){
  :root{
    color-scheme:dark;
    --ink:#f5f5f4; --muted:#a8a29e; --line:#57534e; --paper:#1c1917;
    --btn:#f59e0b; --btn-hover:#fbbf24; --btn-ink:#1c1917;
    --accent:#fbbf24; --accent-soft:#451a03; --mark:#facc15; --mark-ink:#1c1917;
    --card:#292524; --slate-badge:#e7e5e4; --on-badge:#1c1917;
    --link:#93c5fd; --body:#e7e5e4; --topbar:rgba(28,25,23,.94); --focus:#fbbf24;
  }
}
*{box-sizing:border-box}
[hidden]{display:none !important}
html{scroll-behavior:smooth}
::selection{background:var(--accent-soft)}
body{margin:0;display:flex;flex-direction:column;min-height:100vh;min-height:100dvh;font-family:ui-sans-system,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--paper);color:var(--ink);font-size:1rem;line-height:1.5}
a{color:inherit}
a:focus-visible,button:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@keyframes rise{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:translateY(0)}}
@keyframes fadein{from{opacity:0}to{opacity:1}}
main.home,.wrap{animation:fadein .18s ease-out}
.home{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:1.5rem 1rem 3rem;text-align:center}
.home .badge{width:88px;height:88px;border-radius:22px;box-shadow:0 10px 30px rgba(180,83,9,.25)}
.wordmark{font-size:clamp(2.375rem,9vw,2.875rem);font-weight:800;letter-spacing:-1.5px;margin:1.125rem 0 .125rem}
.tagline{color:var(--muted);font-size:1.0625rem;margin:0 0 1.75rem}
.searchbox{display:flex;align-items:center;width:min(620px,100%);background:var(--card);border:1px solid var(--line);border-radius:999px;padding:6px 6px 6px 22px;box-shadow:0 2px 14px rgba(28,25,23,.07)}
.searchbox:focus-within{border-color:var(--btn);outline:3px solid var(--accent-soft);outline-offset:1px}
.searchbox input{flex:1;border:0;outline:0;font-size:1.0625rem;background:transparent;color:var(--ink);min-width:0;min-height:44px}
.searchbox input::placeholder{color:var(--muted);opacity:1}
.searchbox input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
.clear-btn{flex:none;width:44px;height:44px;border:0;background:transparent;color:var(--muted);border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
.clear-btn:hover{color:var(--accent)}
.clear-btn svg{width:18px;height:18px}
.submit-btn{flex:none;border:0;background:var(--btn);color:var(--btn-ink);font-size:1rem;font-weight:600;border-radius:999px;padding:10px 22px;min-height:44px;cursor:pointer;transition:background .15s ease,transform .12s ease,box-shadow .15s ease}
.submit-btn:hover:not(:disabled){background:var(--btn-hover);transform:translateY(-1px);box-shadow:0 4px 12px rgba(180,83,9,.35)}
.submit-btn:active:not(:disabled){transform:translateY(0) scale(.97);box-shadow:none}
.submit-btn:disabled{opacity:.75;cursor:wait}
.kbd-hint{color:var(--muted);font-size:.8125rem;margin:.625rem 0 0}
kbd{font-family:inherit;font-size:.75rem;border:1px solid var(--line);border-bottom-width:2px;border-radius:5px;padding:1px 6px;background:var(--card);color:var(--body)}
.home .stats{margin-top:1.625rem;color:var(--muted);font-size:.875rem;text-align:center;line-height:1.7;max-width:100%}
.home .stats b{color:var(--ink)}
.sources-line{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:10px}
.pill{display:inline-flex;align-items:center;min-height:44px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:4px 14px;font-size:.8125rem;color:var(--muted);text-decoration:none;overflow-wrap:anywhere}
.pill:hover{border-color:var(--btn);color:var(--accent)}
.search-hint{color:var(--accent);font-size:.875rem;margin:.5rem 0 0;text-align:center;min-height:1.25rem}
.notice{background:var(--accent-soft);border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin:14px 0 4px;font-size:.875rem;color:var(--body);overflow-wrap:anywhere}
.notice a{color:var(--accent)}
footer{margin-top:auto;padding:1rem 1rem 1.5rem;color:var(--muted);font-size:.8125rem;text-align:center;line-height:1.8}
.home + footer{margin-top:0}
footer a{color:var(--accent);text-decoration:none;display:inline-flex;align-items:center;min-height:44px;padding:0 6px;vertical-align:middle}
footer a:hover{text-decoration:underline}
.gh-link{display:inline-flex;color:var(--muted);text-decoration:none;min-width:44px;justify-content:center}
.gh-link:hover{color:var(--accent)}
.gh-link svg{width:22px;height:22px;fill:currentColor}
.topbar{position:sticky;top:0;background:var(--topbar);backdrop-filter:blur(6px);border-bottom:1px solid var(--line);padding:12px 16px;display:flex;align-items:center;gap:14px;z-index:5}
.brand{display:inline-flex;align-items:center;gap:10px;text-decoration:none;min-height:44px;flex:none}
.topbar .badge{width:36px;height:36px;border-radius:9px}
.topbar .mini{font-weight:800;font-size:1.25rem;letter-spacing:-.5px}
.topbar .searchbox{flex:1;max-width:620px;padding:4px 4px 4px 18px}
.topbar .searchbox input{font-size:.9375rem}
.topbar .submit-btn{padding:7px 16px;font-size:.875rem}
.topbar .search-hint{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dashlink{margin-left:auto;color:var(--muted);text-decoration:none;font-size:.875rem;white-space:nowrap;display:inline-flex;align-items:center;min-height:44px;padding:0 6px;flex:none}
.dashlink:hover{color:var(--accent)}
.wrap{flex:1;width:100%;max-width:720px;margin:0 auto;padding:8px 16px 60px}
.wrap-wide{max-width:860px}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 4px;align-items:center}
.chip{display:inline-flex;align-items:center;min-height:44px;border:1px solid var(--line);background:var(--card);border-radius:999px;padding:8px 16px;font-size:.84375rem;text-decoration:none;color:var(--muted);transition:background .15s ease,color .15s ease,border-color .15s ease,transform .12s ease;overflow-wrap:anywhere}
.chip:hover{border-color:var(--btn);color:var(--accent)}
.chip:active{transform:scale(.96)}
.chip-active{background:var(--slate-badge);color:var(--on-badge);border-color:var(--slate-badge)}
.chip-active:hover{color:var(--on-badge)}
.pager-current{font-size:.875rem;color:var(--body);padding:0 8px}
.resultline{color:var(--muted);font-size:.84375rem;margin:10px 0 18px;overflow-wrap:anywhere}
.result{margin:0 0 28px;animation:rise .18s ease-out backwards;overflow-wrap:anywhere}
.result:nth-of-type(2){animation-delay:25ms}
.result:nth-of-type(3){animation-delay:50ms}
.result:nth-of-type(4){animation-delay:75ms}
.result:nth-of-type(5){animation-delay:100ms}
.result:nth-of-type(6){animation-delay:125ms}
.result:nth-of-type(7){animation-delay:150ms}
.result:nth-of-type(8){animation-delay:175ms}
.result:nth-of-type(9){animation-delay:200ms}
.result:nth-of-type(n+10){animation-delay:200ms}
.result .urlrow{display:flex;align-items:center;gap:8px;margin-bottom:3px;flex-wrap:wrap}
.srcbadge{background:var(--accent-soft);color:var(--accent);font-size:.71875rem;font-weight:700;border-radius:6px;padding:2px 7px;text-transform:uppercase;letter-spacing:.4px;overflow-wrap:anywhere}
.result .url{color:var(--muted);font-size:.8125rem;overflow-wrap:anywhere}
.result h2{margin:0 0 3px;font-size:1.21875rem;font-weight:600;line-height:1.3}
.result h2 a{color:var(--link);text-decoration:none;transition:color .15s ease}
.result h2 a:hover{text-decoration:underline;color:var(--accent)}
.result p{margin:0;color:var(--body);font-size:.90625rem;line-height:1.55}
mark{background:var(--mark);color:var(--mark-ink);padding:0 1px;border-radius:2px}
.empty{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px;margin-top:22px;overflow-wrap:anywhere}
.empty h1,.empty h2{margin:0 0 8px;font-size:1.1875rem}
.empty p{color:var(--muted);margin:0 0 12px;line-height:1.6}
.empty a{color:var(--accent)}
.empty .searchbox{margin-top:16px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:12px;margin:20px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px}
.card .num{font-size:1.875rem;font-weight:800;letter-spacing:-.5px;overflow-wrap:anywhere}
.card .lbl{color:var(--muted);font-size:.8125rem;margin-top:2px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;margin:0 0 16px}
.panel h2{margin:0 0 14px;font-size:1.0625rem}
.panel .muted{color:var(--muted)}
.panel p.muted{font-size:.8125rem;margin:14px 0 0}
.bar-row{display:grid;grid-template-columns:minmax(0,110px) 1fr 60px;align-items:center;gap:10px;margin:9px 0;font-size:.875rem}
.bar-row .src{overflow-wrap:anywhere}
.bar-row .src a{color:var(--accent);text-decoration:none;display:inline-flex;align-items:center;min-height:44px}
.bar-row .src a:hover{text-decoration:underline}
.bar-track{background:var(--line);border-radius:99px;height:10px;overflow:hidden}
.bar-fill{background:linear-gradient(90deg,var(--btn),#f59e0b);height:100%;border-radius:99px}
.bar-row .n{text-align:right;color:var(--muted)}
.terms{display:flex;flex-wrap:wrap;gap:7px}
.term{display:inline-flex;align-items:center;gap:5px;min-height:44px;background:var(--paper);border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-size:.8125rem;color:var(--body);text-decoration:none;overflow-wrap:anywhere}
.term:hover{border-color:var(--btn);color:var(--accent)}
.term b{color:var(--accent)}
.dash-head{display:flex;align-items:center;gap:12px;margin:22px 0 4px;flex-wrap:wrap}
.dash-head .badge{width:44px;height:44px;border-radius:11px}
.dash-head h1{font-size:1.625rem;margin:0;letter-spacing:-.5px}
.dash-search{margin:18px 0 4px}
.dash-search .search-hint{text-align:left}
.backlink{color:var(--accent);text-decoration:none;display:inline-flex;align-items:center;min-height:44px}
.backlink:hover{text-decoration:underline}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.875em;background:var(--accent-soft);color:var(--body);border-radius:5px;padding:1px 5px;overflow-wrap:anywhere}
.api-doc h1{font-size:1.625rem;letter-spacing:-.5px}
.api-doc h2{font-size:1.0625rem;margin:22px 0 8px}
.api-doc p,.api-doc li{color:var(--body);line-height:1.6}
.api-doc a{color:var(--accent)}
${BAR_WIDTH_CLASSES}
@media (max-width:900px){
  .topbar .mini{display:none}
}
@media (max-width:560px){
  .topbar{display:grid;grid-template-columns:auto 1fr;grid-template-areas:"brand dash" "search search";gap:4px 8px;padding:10px 12px}
  .topbar .brand{grid-area:brand}
  .topbar .mini{display:inline}
  .topbar .dashlink{grid-area:dash;justify-self:end;margin-left:0}
  .topbar .searchbox{grid-area:search;width:100%;max-width:none}
  .result h2{font-size:1.125rem}
  .bar-row{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"src n" "track track"}
  .bar-row .src{grid-area:src}
  .bar-row .n{grid-area:n}
  .bar-track{grid-area:track}
  .empty{padding:20px 16px}
  .panel{padding:16px}
}
@media (max-width:380px){
  .submit-btn{padding:10px 14px}
  .searchbox{padding-left:14px}
  .topbar .searchbox{padding-left:12px}
  .home{padding-left:12px;padding-right:12px}
}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *,*::before,*::after{animation-duration:.01ms !important;animation-delay:0ms !important;transition-duration:.01ms !important}
}
`;

const CLIENT_JS = `
// Interaction feedback: a submitted search always answers back, and "/"
// jumps to the search box from anywhere on the page.
document.querySelectorAll("form.searchbox").forEach((form) => {
  const input = form.querySelector('input[name="q"]');
  const hint = document.getElementById(form.dataset.hint || "");
  const clear = form.querySelector(".clear-btn");
  const submit = form.querySelector(".submit-btn");
  const reset = () => {
    if (submit) {
      submit.disabled = false;
      submit.textContent = "Search";
    }
    form.removeAttribute("aria-busy");
  };
  // A back/forward-cache restore can bring back the submitted state:
  // always reset the button when the page is shown again.
  window.addEventListener("pageshow", reset);
  input?.addEventListener("input", () => {
    if (hint) hint.textContent = "";
    input.removeAttribute("aria-invalid");
    if (clear) clear.hidden = !input.value;
  });
  clear?.addEventListener("click", () => {
    if (input) {
      input.value = "";
      input.focus();
    }
    clear.hidden = true;
    if (hint) hint.textContent = "";
  });
  form.addEventListener("submit", (e) => {
    if (!input || !input.value.trim()) {
      e.preventDefault();
      if (hint) hint.textContent = "Type a word or two to search the index.";
      input?.setAttribute("aria-invalid", "true");
      input?.focus();
      return;
    }
    if (submit) {
      submit.textContent = "Searching…";
      submit.disabled = true;
    }
    form.setAttribute("aria-busy", "true");
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.repeat) return;
  const el = document.activeElement;
  // Do not steal the key from anything interactive: buttons, links,
  // selects and editable elements keep their own keyboard behaviour.
  if (el && (el.isContentEditable || /INPUT|TEXTAREA|SELECT|BUTTON|A/.test(el.tagName))) return;
  const target = document.querySelector('.searchbox input[name="q"]');
  if (!target) return;
  e.preventDefault();
  target.focus();
});
// Show the index build time in the reader's own timezone.
document.querySelectorAll("time[data-local-time]").forEach((el) => {
  const when = new Date(el.getAttribute("datetime") || "");
  if (!Number.isNaN(when.getTime())) el.textContent = when.toLocaleString();
});
`;

function pageShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf9f7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1c1917">
<title>${esc(title)}</title>
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="stylesheet" href="/assets/app.css">
</head>
<body>${body}
<script src="/assets/app.js" defer></script>
</body>
</html>`;
}

function homePage(): string {
  const body = `
<main class="home">
  <img class="badge" src="/assets/logo.png" alt="" aria-hidden="true">
  <h1 class="wordmark">Quarry</h1>
  <p class="tagline">Search developer documentation.</p>
  ${searchForm("home", "")}
  <p class="kbd-hint">Press <kbd>/</kbd> to jump to the search box.</p>
  <div class="stats">
    <b>${info.documents.toLocaleString()}</b> pages indexed · <b>${info.terms.toLocaleString()}</b> terms
    <div class="sources-line">${SOURCE_NAMES.map((s) => `<a class="pill" href="/search?source=${encodeURIComponent(s)}">${esc(s)} · ${(info.sources[s] ?? 0).toLocaleString()}</a>`).join("")}</div>
  </div>
</main>
${siteFooter()}`;
  return pageShell("Quarry: search developer documentation", body);
}

const PAGE_SIZE = 10;

function resultsPage(
  q: string,
  source: string,
  page: number,
  outcome: SearchOutcome,
  notice: string,
): string {
  const totalPages = Math.max(1, Math.ceil(outcome.total / PAGE_SIZE));
  const pageLink = (n: number, label: string) =>
    `<a class="chip" href="/search?q=${encodeURIComponent(q)}${source ? `&source=${encodeURIComponent(source)}` : ""}&page=${n}">${label}</a>`;
  const pager =
    totalPages > 1
      ? `<nav class="chips" aria-label="Result pages">${page > 1 ? pageLink(page - 1, "← Previous") : ""}<span class="pager-current" aria-current="page">Page ${page.toLocaleString()} of ${totalPages.toLocaleString()}</span>${page < totalPages ? pageLink(page + 1, "Next →") : ""}</nav>`
      : "";
  const items = outcome.results
    .map((r) => {
      const href = safeHref(r.url);
      // The section heading joins the link text only when the link
      // really carries the section fragment.
      const heading =
        r.section && href && href.includes("#") ? `${r.title} - ${r.section.heading}` : r.title;
      const title = heading.trim() || "Untitled page";
      const titleHtml = href
        ? `<a href="${esc(href)}">${esc(title)}</a>`
        : `<span>${esc(title)}</span>`;
      return `
<article class="result">
  <div class="urlrow"><span class="srcbadge">${esc(r.source)}</span><span class="url">${esc(prettyUrl(r.url))}</span></div>
  <h2>${titleHtml}</h2>
  <p>${snippetHtml(r.snippet)}</p>
</article>`;
    })
    .join("");
  const searchable = tokenize(q).length > 0;
  const emptyState = !q.trim()
    ? `<div class="empty"><h2>Type a word or two to search</h2><p>${source ? `Searching ${esc(source)} only. ` : ""}Try something like <a href="/search?q=how+do+promises+work${source ? `&source=${encodeURIComponent(source)}` : ""}">how do promises work</a>.</p></div>`
    : !searchable
      ? `<div class="empty"><h2>No searchable words in that query</h2><p>That query is made only of common words like "the" or symbols, so there is nothing to look up. Try documentation terms, for example <a href="/search?q=how+do+promises+work">how do promises work</a>.</p></div>`
      : `<div class="empty"><h2>No results for “${esc(q)}”</h2><p>Quarry only answers from pages its crawler actually fetched. Try different words${source ? `, or <a href="/search?q=${encodeURIComponent(q)}">search all sources</a>` : ""}, or check the <a href="/dashboard">index dashboard</a> to see what the corpus covers.</p></div>`;
  const resultWord = outcome.total === 1 ? "result" : "results";
  const body = `
<header class="topbar">
  <a class="brand" href="/"><img class="badge" src="/assets/logo.png" alt="" aria-hidden="true"><span class="mini">Quarry</span></a>
  ${searchForm("results", q, source)}
  <a class="dashlink" href="/dashboard">Index dashboard</a>
</header>
<main class="wrap">
  <h1 class="sr-only">Search results for ${esc(q || "an empty query")}</h1>
  ${notice ? `<p class="notice">${esc(notice)} <a href="/search?q=${encodeURIComponent(q)}">Dismiss</a></p>` : ""}
  ${sourceChips(source, q)}
  <p class="resultline">${outcome.total.toLocaleString()} ${resultWord} (${outcome.timeMs < 1000 ? `${Math.round(outcome.timeMs)} ms` : `${(outcome.timeMs / 1000).toFixed(2)} seconds`}) in ${source ? esc(source) : "all sources"}</p>
  ${outcome.results.length ? items : emptyState}
  ${pager}
</main>
${siteFooter()}`;
  return pageShell(`${q} - Quarry`, body);
}

function dashboardPage(): string {
  const max = Math.max(0, ...Object.values(info.sources));
  const bars = Object.entries(info.sources)
    .map(([name, count]) => {
      const pct = max > 0 ? Math.round((count / max) * 100) : 0;
      return `
<div class="bar-row"><span class="src"><a href="/search?source=${encodeURIComponent(name)}">${esc(name)}</a></span><div class="bar-track"><div class="bar-fill bar-w-${pct}"></div></div><span class="n">${count.toLocaleString()}</span></div>`;
    })
    .join("");
  const terms = info.topTerms
    .map(
      (t) =>
        `<a class="term" href="/search?q=${encodeURIComponent(t.term)}">${esc(t.term)} <b>${t.documents.toLocaleString()}</b></a>`,
    )
    .join("");
  const builtAtMs = Date.parse(info.builtAt);
  const builtLine = Number.isNaN(builtAtMs)
    ? "Index build date is unavailable in this index file."
    : `Index built <time datetime="${esc(new Date(builtAtMs).toISOString())}" data-local-time>${esc(new Date(builtAtMs).toUTCString())}</time>.`;
  const staleDays = Number.isNaN(builtAtMs)
    ? 0
    : Math.floor((Date.now() - builtAtMs) / 86_400_000);
  const staleNote =
    staleDays > 30
      ? ` That is ${staleDays.toLocaleString()} days ago, so the corpus may be stale.`
      : "";
  const body = `
<main class="wrap wrap-wide">
  <div class="dash-head">
    <a class="brand" href="/" aria-label="Quarry home"><img class="badge" src="/assets/logo.png" alt="" aria-hidden="true"></a>
    <h1>Index dashboard</h1>
  </div>
  <div class="dash-search">${searchForm("dashboard", "")}</div>
  <p class="kbd-hint">Press <kbd>/</kbd> to jump to the search box.</p>
  <div class="cards">
    <div class="card"><div class="num">${info.documents.toLocaleString()}</div><div class="lbl">pages indexed</div></div>
    <div class="card"><div class="num">${info.terms.toLocaleString()}</div><div class="lbl">unique terms</div></div>
    <div class="card"><div class="num">${info.avgDocLength.toLocaleString()}</div><div class="lbl">avg tokens / page</div></div>
    <div class="card"><div class="num">${formatBytes(indexSizeBytes)}</div><div class="lbl">index size on disk</div></div>
  </div>
  <section class="panel"><h2>Pages by source</h2>${bars || `<p class="muted">No pages in this index yet. Run the crawl, then rebuild the index.</p>`}</section>
  <section class="panel"><h2>Most widespread terms (stemmed)</h2>${terms ? `<div class="terms">${terms}</div>` : `<p class="muted">No terms in this index yet.</p>`}
  <p class="muted">Terms are shown in their stemmed form, the form the index stores. Number = in how many pages the term appears. ${builtLine}${staleNote} The server loads the index and assets once at startup, so rebuilding the index or replacing an asset needs a restart to take effect.</p></section>
  <p><a class="backlink" href="/">← Back to search</a></p>
</main>
${siteFooter()}`;
  return pageShell("Index dashboard - Quarry", body);
}

function apiDocsPage(): string {
  const body = `
<main class="wrap api-doc">
  <h1>Quarry API</h1>
  <p>Two read-only JSON endpoints, served by the same engine as the web UI. There is no authentication and no CORS support: cross-origin browser calls will fail, and <code>OPTIONS</code> returns 405. Use the API from the same origin or from a non-browser client.</p>
  <h2><code>GET /api/search</code></h2>
  <p>Parameters: <code>q</code> (required, 1-256 characters), <code>source</code> (optional, must be a source in the index: ${SOURCE_NAMES.map((s) => esc(s)).join(", ") || "none yet"}), <code>limit</code> (optional integer 1-50, default 10), <code>offset</code> (optional integer 0-100000, default 0). Invalid, duplicated or out-of-range parameters return 400 with a JSON error. The response echoes the effective <code>query</code>, <code>source</code>, <code>limit</code>, <code>offset</code> and <code>nextOffset</code> (null on the last page) beside <code>total</code>, <code>timeMs</code> and <code>results</code>. Snippets are raw text with <code>**matched**</code> markers: escape them before putting them into HTML, and check result URL schemes before using them as links.</p>
  <p>Try it: <a href="/api/search?q=how+do+promises+work">/api/search?q=how+do+promises+work</a></p>
  <h2><code>GET /api/stats</code></h2>
  <p>Index statistics as JSON: documents, terms, average document length, pages per source, most widespread terms, build time and index size. Try it: <a href="/api/stats">/api/stats</a></p>
  <h2>Limits</h2>
  <p>Dynamic routes (search, dashboard and the API) share a limit of 60 requests per minute per IP address; asset files and <code>GET /health</code> are exempt. A 429 response carries <code>Retry-After</code> and <code>RateLimit-*</code> headers. Behind a reverse proxy every visitor shares the proxy address, so the limit becomes a shared cap unless the proxy rate-limits first. HTML and API responses are <code>no-store</code>; assets revalidate with ETags.</p>
  <p><a class="backlink" href="/">← Back to search</a></p>
</main>
${siteFooter()}`;
  return pageShell("API - Quarry", body);
}

function errorPage(status: number, title: string, message: string): string {
  return pageShell(
    `${title} - Quarry`,
    `<main class="wrap"><div class="empty"><h1>${status} ${esc(title)}</h1><p>${esc(message)}</p>${searchForm("error", "")}</div></main>${siteFooter()}`,
  );
}

// ---------- static assets ----------

interface StaticAsset {
  type: string;
  body: Buffer;
  gzipBody?: Buffer;
  etag: string;
  cacheControl: string;
  csp: string;
}

function makeAsset(
  type: string,
  body: Buffer,
  cacheControl: string,
  csp: string,
  compressible: boolean,
): StaticAsset {
  return {
    type,
    body,
    ...(compressible ? { gzipBody: gzipSync(body) } : {}),
    etag: `"${createHash("sha256").update(body).digest("base64url")}"`,
    cacheControl,
    csp,
  };
}

// Static assets never change at runtime: read them once at startup
// instead of doing synchronous filesystem reads on every request. A
// missing asset is a startup warning, not a silent broken image. The
// stylesheet and script are same-origin files so the CSP needs no
// 'unsafe-inline'. Direct navigation to an asset (notably the SVG)
// gets a sandbox CSP so it cannot script in this origin.
const ASSETS: Record<string, StaticAsset> = {
  "/assets/app.css": makeAsset(
    "text/css; charset=utf-8",
    Buffer.from(CSS),
    "no-cache",
    "default-src 'none'; sandbox",
    true,
  ),
  "/assets/app.js": makeAsset(
    "text/javascript; charset=utf-8",
    Buffer.from(CLIENT_JS),
    "no-cache",
    "default-src 'none'; sandbox",
    true,
  ),
};
for (const [route, file, type] of [
  ["/assets/logo.png", "logo.png", "image/png"],
  ["/assets/favicon.png", "favicon.png", "image/png"],
  ["/assets/logo.svg", "logo.svg", "image/svg+xml"],
] as const) {
  const path = fileURLToPath(new URL(`../assets/${file}`, import.meta.url));
  if (existsSync(path)) {
    ASSETS[route] = makeAsset(
      type,
      readFileSync(path),
      "public, max-age=86400",
      "default-src 'none'; sandbox",
      type === "image/svg+xml",
    );
  } else {
    console.error(`Warning: asset ${file} is missing, ${route} will return 404.`);
  }
}

// ---------- server ----------

// Security headers on every response. Pages load one same-origin
// stylesheet and script and use no inline style or script, so the CSP
// allows no inline code at all. HSTS is deliberately absent: this
// server speaks plain HTTP on loopback by default, so TLS and HSTS
// belong to the reverse proxy used for any wider exposure.
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

// Per-IP rate limit for every dynamic route (HTML search included:
// it runs the same synchronous engine as the API, so limiting only the
// API left the expensive route unlimited). Asset files and /health
// are exempt. 60 requests per minute per IP is far above human use.
// The bucket map is capped with oldest-first eviction and swept on a
// timer, so rotating addresses cannot grow it without bound or turn
// cleanup into a full scan on every request. Behind a reverse proxy
// all visitors share the proxy address and therefore one bucket.
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_BUCKETS = 10_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

interface RateResult {
  limited: boolean;
  remaining: number;
  retryAfterSec: number;
  resetSec: number;
}

function rateCheck(ip: string): RateResult {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    if (!bucket && rateBuckets.size >= RATE_MAX_BUCKETS) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.delete(ip);
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  return {
    limited: bucket.count > RATE_LIMIT,
    remaining: Math.max(0, RATE_LIMIT - bucket.count),
    retryAfterSec,
    resetSec: retryAfterSec,
  };
}

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now >= bucket.resetAt) rateBuckets.delete(key);
  }
}, RATE_WINDOW_MS);
sweep.unref();

const MAX_QUERY_LENGTH = 256;
const KNOWN_ROUTES = new Set([
  "/",
  "/search",
  "/dashboard",
  "/api",
  "/api/search",
  "/api/stats",
  "/health",
  ...Object.keys(ASSETS),
]);

function duplicateParam(url: URL, names: string[]): string | null {
  for (const name of names) {
    if (url.searchParams.getAll(name).length > 1) return name;
  }
  return null;
}

// Strict integer parameters: decimal digits only, inside the range.
// Anything else is a 400, never a silent coercion.
function intParam(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): { value: number } | { error: string } {
  const raw = url.searchParams.get(name);
  if (raw === null) return { value: fallback };
  if (!/^\d+$/.test(raw)) {
    return { error: `Parameter "${name}" must be an integer between ${min} and ${max}.` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { error: `Parameter "${name}" must be an integer between ${min} and ${max}.` };
  }
  return { value };
}

// DNS-rebinding guard for the default loopback bind: a rebound name
// resolving to 127.0.0.1 arrives with that name in the Host header, so
// only loopback host names (with the bound port, when a port is sent)
// are served. A non-loopback bind is an explicit exposure decision and
// accepts any Host; access control then belongs to the proxy in front.
function hostAllowed(req: IncomingMessage): boolean {
  if (!boundToLoopback) return true;
  const host = req.headers.host;
  if (!host) return false;
  let hostname: string;
  let port: string;
  try {
    const parsed = new URL(`http://${host}`);
    hostname = parsed.hostname.toLowerCase();
    port = parsed.port;
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : PORT;
  return port === "" || Number(port) === boundPort;
}

// The handler is wrapped so no single request can take the process
// down: a malformed request-target makes new URL() throw, and before
// this guard that exception escaped the handler and exited the server
// (Q-ADV-1). Error logs carry the path only, never the query string,
// so search terms stay out of the logs.
const server = createServer((req, res) => {
  try {
    route(req, res);
  } catch (err) {
    const path = (req.url ?? "?").split("?")[0];
    console.error(
      `request failed for ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (!res.headersSent) {
      res.writeHead(500, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
      });
    }
    if (!res.writableEnded) res.end(req.method === "HEAD" ? undefined : "Internal error");
  }
});
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxConnections = 100;

function route(req: IncomingMessage, res: ServerResponse): void {
  const isHead = req.method === "HEAD";
  const send = (
    code: number,
    type: string,
    body: string | Buffer,
    extra: Record<string, string> = {},
  ) => {
    const wantsGzip =
      typeof body === "string" &&
      body.length > 1024 &&
      /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    const payload = wantsGzip ? gzipSync(body) : body;
    res.writeHead(code, {
      "content-type": type,
      "content-length": String(Buffer.byteLength(payload as string)),
      "cache-control": "no-store",
      vary: "Accept-Encoding",
      ...(wantsGzip ? { "content-encoding": "gzip" } : {}),
      ...SECURITY_HEADERS,
      ...extra,
    });
    res.end(isHead ? undefined : payload);
  };
  const sendJson = (code: number, value: unknown, extra: Record<string, string> = {}) =>
    send(code, "application/json; charset=utf-8", JSON.stringify(value, null, 2), extra);
  const sendError = (code: number, title: string, message: string, extra: Record<string, string> = {}) => {
    if ((req.url ?? "").startsWith("/api")) return sendJson(code, { error: message }, extra);
    return send(code, "text/html; charset=utf-8", errorPage(code, title, message), extra);
  };

  if (!hostAllowed(req)) {
    return sendError(403, "Forbidden", "This server only answers to loopback host names.");
  }

  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return sendError(400, "Bad request", "That request target could not be parsed.");
  }

  // Canonical routes: a trailing slash or a percent-encoded spelling of
  // a known route redirects to the canonical path, query preserved.
  if (!KNOWN_ROUTES.has(url.pathname)) {
    let decoded: string | null = null;
    try {
      decoded = decodeURIComponent(url.pathname);
    } catch {
      return sendError(400, "Bad request", "That path has malformed percent-encoding.");
    }
    const trimmed = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const canonical = KNOWN_ROUTES.has(trimmed)
      ? trimmed
      : decoded && KNOWN_ROUTES.has(decoded)
        ? decoded
        : null;
    if (canonical) {
      res.writeHead(301, {
        location: `${canonical}${url.search}`,
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
      });
      res.end(isHead ? undefined : "Moved permanently");
      return;
    }
  }

  // The server is read-only: only GET and HEAD are meaningful. Anything
  // else gets a 405 instead of being silently served like a GET. There
  // is no CORS support, so OPTIONS is a 405 too (documented at /api).
  if (req.method !== "GET" && !isHead) {
    return sendError(405, "Method not allowed", "Quarry is read-only: use GET or HEAD.", {
      allow: "GET, HEAD",
    });
  }

  const asset = ASSETS[url.pathname];
  if (asset) {
    const headers: Record<string, string> = {
      "content-type": asset.type,
      etag: asset.etag,
      "cache-control": asset.cacheControl,
      "content-security-policy": asset.csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY",
      "cross-origin-resource-policy": "same-origin",
      vary: "Accept-Encoding",
    };
    if (req.headers["if-none-match"] === asset.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const useGzip = asset.gzipBody && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    const payload = useGzip ? (asset.gzipBody as Buffer) : asset.body;
    res.writeHead(200, {
      ...headers,
      "content-length": String(payload.length),
      ...(useGzip ? { "content-encoding": "gzip" } : {}),
    });
    res.end(isHead ? undefined : payload);
    return;
  }

  if (url.pathname === "/health") {
    return sendJson(200, { ok: true });
  }

  // Every remaining route is dynamic and shares the rate limit.
  const rate = rateCheck(req.socket.remoteAddress ?? "unknown");
  const rateHeaders: Record<string, string> = {
    "ratelimit-limit": String(RATE_LIMIT),
    "ratelimit-remaining": String(rate.remaining),
    "ratelimit-reset": String(rate.resetSec),
  };
  if (rate.limited) {
    return sendError(
      429,
      "Too many requests",
      "Rate limit exceeded: 60 requests per minute per IP address.",
      { ...rateHeaders, "retry-after": String(rate.retryAfterSec) },
    );
  }
  const sendDynamic = (
    code: number,
    type: string,
    body: string | Buffer,
    extra: Record<string, string> = {},
  ) => send(code, type, body, { ...rateHeaders, ...extra });
  const sendDynamicJson = (code: number, value: unknown) =>
    sendDynamic(code, "application/json; charset=utf-8", JSON.stringify(value, null, 2));
  const sendDynamicError = (code: number, title: string, message: string) => {
    if (url.pathname.startsWith("/api")) return sendDynamicJson(code, { error: message });
    return sendDynamic(code, "text/html; charset=utf-8", errorPage(code, title, message));
  };

  if (url.pathname === "/") {
    return sendDynamic(200, "text/html; charset=utf-8", homePage());
  }

  if (url.pathname === "/search") {
    const dup = duplicateParam(url, ["q", "source", "page"]);
    if (dup) return sendDynamicError(400, "Bad request", `Parameter "${dup}" was given more than once.`);
    const q = url.searchParams.get("q") ?? "";
    if (q.length > MAX_QUERY_LENGTH) {
      return sendDynamicError(400, "Bad request", `Query is too long: ${MAX_QUERY_LENGTH} characters at most.`);
    }
    const pageParam = intParam(url, "page", 1, 1, 1_000_000);
    if ("error" in pageParam) return sendDynamicError(400, "Bad request", pageParam.error);
    const requestedSource = url.searchParams.get("source") ?? "";
    const knownSource = !requestedSource || SOURCE_NAMES.includes(requestedSource);
    const source = knownSource ? requestedSource : "";
    const notice = knownSource
      ? ""
      : `"${requestedSource}" is not a source in this index, so all sources were searched instead.`;
    // Clamp the page to what the corpus could ever fill before
    // searching, so a huge page number cannot force a huge offset.
    const corpus = source ? (info.sources[source] ?? 0) : info.documents;
    const maxPage = Math.max(1, Math.ceil(corpus / PAGE_SIZE));
    const page = Math.min(pageParam.value, maxPage);
    const outcome = search(index, q, {
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
      source: source || undefined,
    });
    const totalPages = Math.max(1, Math.ceil(outcome.total / PAGE_SIZE));
    if (pageParam.value > totalPages && (outcome.total > 0 || pageParam.value > 1)) {
      // Past the end: redirect to the canonical last page instead of
      // serving it under the wrong URL or searching a second time.
      const params = new URLSearchParams({ q });
      if (source) params.set("source", source);
      if (totalPages > 1) params.set("page", String(totalPages));
      res.writeHead(302, {
        location: `/search?${params.toString()}`,
        "cache-control": "no-store",
        ...SECURITY_HEADERS,
        ...rateHeaders,
      });
      res.end(isHead ? undefined : "Found");
      return;
    }
    return sendDynamic(200, "text/html; charset=utf-8", resultsPage(q, source, page, outcome, notice));
  }

  if (url.pathname === "/dashboard") {
    return sendDynamic(200, "text/html; charset=utf-8", dashboardPage());
  }

  if (url.pathname === "/api") {
    return sendDynamic(200, "text/html; charset=utf-8", apiDocsPage());
  }

  if (url.pathname === "/api/search") {
    const dup = duplicateParam(url, ["q", "source", "limit", "offset"]);
    if (dup) return sendDynamicError(400, "Bad request", `Parameter "${dup}" was given more than once.`);
    const q = url.searchParams.get("q");
    if (q === null || q.trim() === "") {
      return sendDynamicError(400, "Bad request", 'Parameter "q" is required and must not be empty.');
    }
    if (q.length > MAX_QUERY_LENGTH) {
      return sendDynamicError(400, "Bad request", `Parameter "q" is too long: ${MAX_QUERY_LENGTH} characters at most.`);
    }
    const source = url.searchParams.get("source") ?? undefined;
    if (source !== undefined && !SOURCE_NAMES.includes(source)) {
      return sendDynamicError(
        400,
        "Bad request",
        `Unknown source "${source}". Sources in this index: ${SOURCE_NAMES.join(", ") || "none"}.`,
      );
    }
    const limitParam = intParam(url, "limit", 10, 1, 50);
    if ("error" in limitParam) return sendDynamicError(400, "Bad request", limitParam.error);
    const offsetParam = intParam(url, "offset", 0, 0, 100_000);
    if ("error" in offsetParam) return sendDynamicError(400, "Bad request", offsetParam.error);
    const outcome = search(index, q, {
      limit: limitParam.value,
      offset: offsetParam.value,
      source,
    });
    const nextOffset =
      offsetParam.value + outcome.results.length < outcome.total
        ? offsetParam.value + limitParam.value
        : null;
    return sendDynamicJson(200, {
      query: q,
      source: source ?? null,
      limit: limitParam.value,
      offset: offsetParam.value,
      nextOffset,
      ...outcome,
    });
  }

  if (url.pathname === "/api/stats") {
    return sendDynamicJson(200, { ...info, indexSizeBytes, indexSizeMb });
  }

  return sendDynamic(
    404,
    "text/html; charset=utf-8",
    pageShell(
      "Not found - Quarry",
      `<main class="wrap"><div class="empty"><h1>404 Not found</h1><p>That page is not here.</p>${searchForm("notfound", "")}</div></main>${siteFooter()}`,
    ),
  );
}

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Stop the other server, or pick another port: PORT=3001 node src/server.ts`);
  } else {
    console.error(`Could not start the server on ${HOST}:${PORT}: ${err.message}`);
  }
  process.exit(1);
});

// Graceful shutdown: stop taking connections, let in-flight requests
// finish, and force the exit after five seconds.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

server.listen(PORT, HOST, () => {
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : PORT;
  const shownHost = HOST.includes(":") && !HOST.startsWith("[") ? `[${HOST}]` : HOST;
  console.log(
    `Quarry: ${info.documents} docs, ${info.terms} terms, index ${formatBytes(indexSizeBytes)}, http://${shownHost}:${boundPort}`,
  );
  if (!boundToLoopback) {
    console.error(
      "Warning: HOST is not loopback. The search, dashboard and API are unauthenticated over plain HTTP; put a TLS reverse proxy with access control in front.",
    );
  }
});
