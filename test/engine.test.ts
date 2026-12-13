import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, search, stats } from "../src/engine.ts";
import type { CrawledPage } from "../src/crawler.ts";

function page(url: string, source: string, title: string, text: string): CrawledPage {
  return { url, source, title, headings: title, text };
}

const corpus: CrawledPage[] = [
  page(
    "https://docs.example/promise",
    "MDN",
    "Promise",
    "A promise represents the eventual completion of an asynchronous operation. " +
      "Promises chain with then and catch. A promise can be pending, fulfilled or rejected.",
  ),
  page(
    "https://docs.example/arrays",
    "MDN",
    "Array",
    "An array is a list-like object. Arrays have methods like map, filter and reduce " +
      "for transforming collections of values.",
  ),
  page(
    "https://docs.example/cooking",
    "Node.js",
    "Dinner notes",
    "Boil the pasta in salted water. A promise to serve dinner at eight was made " +
      "to the guests, with arrays of cutlery on the table.",
  ),
];

const index = buildIndex(corpus);

test("search ranks the on-topic page first", () => {
  const out = search(index, "how do promises work");
  assert.ok(out.results.length >= 2);
  assert.equal(out.results[0]?.url, "https://docs.example/promise");
});

test("a title match beats a passing body mention", () => {
  const out = search(index, "array");
  assert.equal(out.results[0]?.url, "https://docs.example/arrays");
});

test("snippets highlight the matched terms", () => {
  const out = search(index, "promise");
  assert.ok(out.results[0]?.snippet.includes("**"));
});

test("offset pages through the full result set (U1)", () => {
  const many = buildIndex(
    Array.from({ length: 25 }, (_, i) =>
      page(
        `https://docs.example/widget${i}`,
        "MDN",
        `Widget ${i}`,
        `The widget reference page ${i} describes widget behaviour and widget usage in detail.`,
      ),
    ),
  );
  const p1 = search(many, "widget", { limit: 10, offset: 0 });
  const p2 = search(many, "widget", { limit: 10, offset: 10 });
  const p3 = search(many, "widget", { limit: 10, offset: 20 });
  assert.equal(p1.total, 25);
  assert.equal(p1.results.length, 10);
  assert.equal(p2.results.length, 10);
  assert.equal(p3.results.length, 5);
  const urls = new Set([...p1.results, ...p2.results, ...p3.results].map((r) => r.url));
  assert.equal(urls.size, 25); // pages are disjoint and cover the whole set
});

test("a C++ page is findable by searching for C++ (K3)", () => {
  const cppIndex = buildIndex([
    page(
      "https://docs.example/cpp",
      "MDN",
      "C++ guide",
      "C++ is a compiled language. Modern C++ code uses smart pointers and templates throughout.",
    ),
    ...corpus,
  ]);
  const out = search(cppIndex, "C++");
  assert.ok(out.total >= 1);
  assert.equal(out.results[0]?.url, "https://docs.example/cpp");
  const sharp = search(cppIndex, "C#");
  assert.equal(sharp.total, 0); // no C# page in this corpus
});

test("literal ** pairs in page text are not treated as match markers (U6)", () => {
  const mdIndex = buildIndex([
    page(
      "https://docs.example/markdown",
      "MDN",
      "Markdown notes",
      "Write **bold** words carefully. A zebra appears in this example about markdown formatting and emphasis.",
    ),
  ]);
  const out = search(mdIndex, "zebra");
  assert.equal(out.results.length, 1);
  const snippet = out.results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**zebra**"), "the genuine match keeps its markers");
  assert.ok(!snippet.includes("**bold**"), "the literal pair must not survive as a marker pair");
});

test("source filter restricts results", () => {
  const out = search(index, "promise", { source: "Node.js" });
  assert.ok(out.results.every((r) => r.source === "Node.js"));
});

test("stats report the corpus honestly", () => {
  const s = stats(index);
  assert.equal(s.documents, 3);
  assert.equal(s.sources["MDN"], 2);
  assert.ok(s.terms > 10);
});

test("terms colliding with Object.prototype are indexed and searchable", () => {
  const tricky = buildIndex([
    page(
      "https://docs.example/ctor",
      "MDN",
      "constructor",
      "The constructor method is a special method of a class for creating " +
        "and initializing an object instance of that class.",
    ),
    ...corpus,
  ]);
  const out = search(tricky, "constructor");
  assert.equal(out.results[0]?.url, "https://docs.example/ctor");
  // a prototype name that is NOT in the index must not explode the search
  const none = search(tricky, "hasOwnProperty");
  assert.ok(Array.isArray(none.results));
});

test("a query with no corpus match returns nothing, not an invention", () => {
  const out = search(index, "quantum chromodynamics");
  assert.equal(out.total, 0);
});

test("overlapping query terms highlight once, without nested markers", () => {
  const idx = buildIndex([
    { url: "https://example.com/js", source: "MDN", title: "JavaScript", headings: "", text: "JavaScript and java are different languages. ".repeat(4) },
  ]);
  const out = search(idx, "java javascript");
  const snippet = out.results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**JavaScript**"), snippet);
  assert.ok(!snippet.includes("****"), `markers must not nest: ${snippet}`);
});

test("fractional limit and offset are floored in the engine", () => {
  const out = search(index, "promise", { limit: 2.5, offset: 0.5 });
  assert.equal(out.results.length, 2);
});

test("search links to the section containing the match", () => {
  const intro = "General introduction to the module and its main ideas. ";
  const first = "Setup steps for installing the package on a machine. ";
  const second = "The error ERR_SOCKET_CLOSED means the socket closed early. ";
  const text = intro + "Setup " + first + "Socket errors " + second;
  const idx = buildIndex([
    {
      url: "https://docs.example/errors",
      source: "Node.js",
      title: "Errors",
      headings: "Setup Socket errors",
      text,
      sections: [
        { id: "setup", heading: "Setup", offset: text.indexOf("Setup") },
        { id: "socket-errors", heading: "Socket errors", offset: text.indexOf("Socket errors") },
      ],
    },
  ]);
  const hit = search(idx, "ERR_SOCKET_CLOSED socket closed").results[0];
  assert.ok(hit);
  assert.equal(hit.url, "https://docs.example/errors#socket-errors");
  assert.deepEqual(hit.section, { id: "socket-errors", heading: "Socket errors" });
  assert.ok(hit.snippet.includes("**"), "snippet keeps the matched line highlighted");
});

test("search links to the page top when the match precedes every section", () => {
  const text = "Quokka handling is described in the introduction. Setup follows later on.";
  const idx = buildIndex([
    {
      url: "https://docs.example/guide",
      source: "MDN",
      title: "Guide",
      headings: "Setup",
      text,
      sections: [{ id: "setup", heading: "Setup", offset: text.indexOf("Setup") }],
    },
    page("https://docs.example/old", "MDN", "Old", "Quokka notes from an older crawl."),
  ]);
  const results = search(idx, "quokka").results;
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.ok(!r.url.includes("#"), `no fragment for ${r.url}`);
    assert.equal(r.section, undefined);
  }
});

test("exact error text anchors on its entry, not the contents list", () => {
  const toc = (
    "ERR_SOCKET_BAD_PORT ERR_SOCKET_BAD_TYPE ERR_SOCKET_BUFFER_SIZE " +
    "ERR_SOCKET_CLOSED ERR_SOCKET_CLOSED_BEFORE_CONNECTION ERR_SOCKET_CONNECTION_TIMEOUT " +
    "ERR_STREAM_ALREADY_FINISHED ERR_STREAM_CANNOT_PIPE ERR_STREAM_DESTROYED ERR_STREAM_NULL_VALUES " +
    "ERR_STREAM_PREMATURE_CLOSE ERR_STREAM_PUSH_AFTER_EOF ERR_STREAM_UNSHIFT_AFTER_END_EVENT " +
    "ERR_STRING_TOO_LONG ERR_TLS_CERT_ALTNAME_INVALID ERR_TLS_DH_PARAM_SIZE ERR_TLS_HANDSHAKE_TIMEOUT "
  );
  const entry =
    "ERR_SOCKET_CLOSED An attempt was made to operate on an already. " +
    "The operation fails because the socket is no longer connected to anything.";
  const text = toc + entry;
  const idx = buildIndex([
    {
      url: "https://docs.example/errors",
      source: "Node.js",
      title: "Errors",
      headings: "ERR_SOCKET_CLOSED",
      text,
      sections: [
        { id: "err_socket_closed", heading: "ERR_SOCKET_CLOSED", offset: text.indexOf(entry) },
      ],
    },
  ]);
  const hit = search(idx, "ERR_SOCKET_CLOSED").results[0];
  assert.ok(hit);
  assert.equal(hit.url, "https://docs.example/errors#err_socket_closed");
  assert.ok(hit.snippet.includes("already"), hit.snippet);
});
