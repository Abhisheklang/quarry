import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, search, stats, stripBoilerplate } from "../src/engine.ts";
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

test("snippets highlight whole matched words, not substrings (M1)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/cat",
      "MDN",
      "Cats",
      "The cat sat still. Concatenate strings, study education, and do not prune the brunch menu today.",
    ),
  ]);
  const snippet = search(idx, "cat").results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**cat**"), snippet);
  assert.ok(!snippet.includes("**Concatenate**"), snippet);
  assert.ok(!snippet.includes("**education**"), snippet);
  const runSnippet = search(idx, "run").results[0]?.snippet ?? "";
  assert.ok(!runSnippet.includes("**prune**"), runSnippet);
  assert.ok(!runSnippet.includes("**brunch**"), runSnippet);
});

test("C++, C# and standalone C highlight and anchor in snippets (M1)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/langs",
      "MDN",
      "Languages",
      "Opening words about compilers and runtimes in general terms for readers. " +
        "C++ templates, C# generics, and the C language each have their own rules and history.",
    ),
  ]);
  assert.ok(search(idx, "C++").results[0]?.snippet.includes("**C++**"));
  assert.ok(search(idx, "C#").results[0]?.snippet.includes("**C#**"));
  const cSnippet = search(idx, "C").results[0]?.snippet ?? "";
  assert.ok(cSnippet.includes("**C** language"), cSnippet);
  assert.ok(!cSnippet.includes("**C++**"), cSnippet);
});

test("snippet matching follows stems across surface forms (M1)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/study",
      "MDN",
      "Study",
      "Study the family method and stay happy while the work continues for everyone involved.",
    ),
  ]);
  const snippet = search(idx, "studies families happily").results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**Study**"), snippet);
  assert.ok(snippet.includes("**family**"), snippet);
  assert.ok(snippet.includes("**happy**"), snippet);
});

test("literal asterisk runs never become highlight markers (L1)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/stars",
      "MDN",
      "Stars",
      "Write ***bold*** and ****more**** then *zebra appears in this sentence with ordinary words around it.",
    ),
  ]);
  const snippet = search(idx, "zebra").results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**zebra**"), snippet);
  assert.ok(!snippet.includes("**bold**"), snippet);
  assert.ok(!snippet.includes("**more**"), snippet);
  assert.ok(!snippet.includes("***zebra"), snippet);
});

test("a title-only match snippets the title and links to the page top (L4)", () => {
  const text = "General introduction words without the animal name in the body text at all here.";
  const idx = buildIndex([
    {
      url: "https://docs.example/quokka",
      source: "MDN",
      title: "Quokka guide",
      headings: "Setup",
      text,
      sections: [{ id: "setup", heading: "Setup", offset: 0 }],
    },
  ]);
  const hit = search(idx, "quokka").results[0];
  assert.ok(hit);
  assert.ok(hit.snippet.includes("**Quokka**"), hit.snippet);
  assert.equal(hit.url, "https://docs.example/quokka");
  assert.equal(hit.section, undefined);
});

test("BM25 scores match the formula, with saturation and length norm", () => {
  const bare = (url: string, text: string): CrawledPage => ({
    url, source: "MDN", title: "", headings: "", text,
  });
  const one = buildIndex([bare("https://docs.example/one", "zebra")]);
  const oneScore = search(one, "zebra").results[0]?.score ?? 0;
  assert.ok(Math.abs(oneScore - Math.log(4 / 3)) < 1e-6, `${oneScore}`);

  const saturated = buildIndex([
    bare("https://docs.example/a", "zebra zebra alpha beta"),
    bare("https://docs.example/b", "alpha beta gamma delta"),
  ]);
  const satScore = search(saturated, "zebra").results[0]?.score ?? 0;
  // idf = ln(2), combined tf = 2, saturation factor = 2 * 2.2 / 3.2.
  assert.ok(Math.abs(satScore - Math.log(2) * 1.375) < 1e-6, `${satScore}`);

  const lengths = buildIndex([
    bare("https://docs.example/short", "zebra alpha beta gamma"),
    bare(
      "https://docs.example/long",
      "zebra alpha beta gamma delta epsilon zeta eta theta iota kappa lambda",
    ),
  ]);
  const [shortHit, longHit] = search(lengths, "zebra").results;
  assert.equal(shortHit?.url, "https://docs.example/short");
  const idf = Math.log(1.2);
  const shortExpected = idf * ((1.6 * 2.2) / 2.8);
  assert.ok(Math.abs((shortHit?.score ?? 0) - shortExpected) < 1e-6);
  assert.ok((longHit?.score ?? 0) < (shortHit?.score ?? 0));
});

test("field weights are effective weights, with no double counting (M2)", () => {
  const idx = buildIndex([
    page("https://docs.example/body", "MDN", "Alpha", "zebra one two three four five six seven eight nine ten"),
    page("https://docs.example/title", "MDN", "Zebra", "one two three four five six seven eight nine ten eleven"),
    {
      url: "https://docs.example/head",
      source: "MDN",
      title: "Alpha",
      headings: "Zebra section",
      text: "Intro words here. Zebra section. More body words follow after the heading text here now.",
    },
  ]);
  const urls = search(idx, "zebra").results.map((r) => r.url);
  assert.deepEqual(urls, [
    "https://docs.example/title",
    "https://docs.example/head",
    "https://docs.example/body",
  ]);
  const headingEntry = idx.postings["zebra"]?.find((e) => e[0] === 2);
  assert.deepEqual(headingEntry?.slice(1, 4), [0, 1, 0], "heading term is not also body tf");

  const titleH1 = buildIndex([
    {
      url: "https://docs.example/h1",
      source: "MDN",
      title: "Zebra",
      headings: "Zebra\nOther section",
      text: "Zebra Other section Body words follow here in the page content for readers.",
    },
  ]);
  const entry = titleH1.postings["zebra"]?.[0];
  assert.deepEqual(entry?.slice(1, 4), [1, 0, 0], "title repeated as h1 counts once, in the title field");
  assert.equal(titleH1.docs[0]?.len, 7, "doc length is body length, not title and heading repetitions");
});

test("matching every term and the exact phrase outranks repetition (M3)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/prose",
      "Node.js",
      "Sockets",
      "socket closed socket closed socket closed prose about sockets closing and connections ending here",
    ),
    page(
      "https://docs.example/code",
      "Node.js",
      "Errors",
      "ERR_SOCKET_CLOSED means the connection ended. The socket closed early during request handling.",
    ),
  ]);
  assert.equal(search(idx, "ERR_SOCKET_CLOSED").results[0]?.url, "https://docs.example/code");

  const coordination = buildIndex([
    page("https://docs.example/one-term", "MDN", "Alpha", "zebra zebra zebra zebra zebra alpha beta gamma"),
    page("https://docs.example/all-terms", "MDN", "Beta", "zebra yak quokka alpha beta gamma delta epsilon"),
  ]);
  assert.equal(
    search(coordination, "zebra yak quokka").results[0]?.url,
    "https://docs.example/all-terms",
  );
});

test("quoted phrases must appear as written, codes compare whole (M3)", () => {
  const idx = buildIndex([
    page(
      "https://docs.example/long-code",
      "Node.js",
      "Errors",
      "ERR_SOCKET_CLOSED_BEFORE_CONNECTION is a longer code with explanation words around it here.",
    ),
    page(
      "https://docs.example/exact-code",
      "Node.js",
      "Errors",
      "ERR_SOCKET_CLOSED is the exact code with explanation words around it here today.",
    ),
    page(
      "https://docs.example/scattered",
      "Node.js",
      "Sockets",
      "The socket was open. Much later it closed after the request finished handling.",
    ),
  ]);
  assert.deepEqual(
    search(idx, '"ERR_SOCKET_CLOSED"').results.map((r) => r.url),
    ["https://docs.example/exact-code"],
  );
  const codeResults = search(idx, "ERR_SOCKET_CLOSED").results;
  const longSnippet = codeResults.find((r) => r.url.endsWith("long-code"))?.snippet ?? "";
  assert.ok(!longSnippet.includes("**ERR_SOCKET_CLOSED_BEFORE_CONNECTION**"), longSnippet);
  assert.ok(
    !search(idx, '"socket closed"').results.some((r) => r.url.endsWith("scattered")),
    "scattered words are not the quoted phrase",
  );
});

test("negation excludes, and can't is searchable (M3)", () => {
  const idx = buildIndex([
    page("https://docs.example/rejected", "MDN", "Promise", "A promise can be rejected and the rejected handlers run."),
    page("https://docs.example/pending", "MDN", "Promise", "A promise can be pending while handlers wait for settlement."),
  ]);
  assert.deepEqual(
    search(idx, "promise not rejected").results.map((r) => r.url),
    ["https://docs.example/pending"],
  );
  assert.deepEqual(
    search(idx, "promise -rejected").results.map((r) => r.url),
    ["https://docs.example/pending"],
  );
  const cant = buildIndex([
    page("https://docs.example/connect", "MDN", "Connect", "You can't connect to the server when the socket is closed."),
  ]);
  assert.equal(search(cant, "can't connect").total, 1);
});

test("equal scores tie-break by url, whatever the build order (L3)", () => {
  const a = page("https://docs.example/a", "MDN", "A", "zebra delta epsilon zeta");
  const b = page("https://docs.example/b", "MDN", "B", "zebra alpha beta gamma");
  for (const idx of [buildIndex([a, b]), buildIndex([b, a])]) {
    assert.deepEqual(
      search(idx, "zebra").results.map((r) => r.url),
      ["https://docs.example/a", "https://docs.example/b"],
    );
  }
});

test("limit and offset are bounded and non-finite values use defaults (M5)", () => {
  assert.equal(search(index, "promise", { limit: Number.NaN }).results.length, 2);
  assert.ok(search(index, "promise", { limit: Infinity }).results.length <= 50);
  assert.equal(search(index, "promise", { limit: 0 }).results.length, 0);
  assert.equal(search(index, "promise", { limit: -3 }).results.length, 0);
  const past = search(index, "promise", { offset: 999 });
  assert.equal(past.results.length, 0);
  assert.ok(past.total >= 2);
  assert.equal(search(index, "promise", { offset: Number.NaN }).results.length, 2);
  assert.ok(search(index, "zebra ".repeat(500)).total >= 0, "oversized query is capped, not fatal");
});

test("snippet scan is linear over a long alphanumeric run (M5)", () => {
  const idx = buildIndex([
    page("https://docs.example/run", "MDN", "Run", `${"a".repeat(100_000)} zebra appears here`),
  ]);
  const hit = search(idx, "zebra missingterm").results[0];
  assert.ok(hit?.snippet.includes("**zebra**"), hit?.snippet.slice(0, 120));
});

test("the densest cluster is found past the first 120 matches (L4)", () => {
  const text =
    ("zebra " + "filler ".repeat(20)).repeat(150) +
    "zebra yak zebra yak zebra yak final cluster with ordinary prose words around it";
  const idx = buildIndex([page("https://docs.example/long", "MDN", "Long", text)]);
  const snippet = search(idx, "zebra yak").results[0]?.snippet ?? "";
  assert.ok(snippet.includes("**yak**"), snippet);
  assert.ok(snippet.includes("final cluster"), snippet);
});

test("decomposed accents do not shift the snippet anchor or section (L4)", () => {
  const text =
    "cafe\u0301 ".repeat(30) +
    "zebra appears here with ordinary words around the match for snippet testing purposes";
  const idx = buildIndex([
    {
      url: "https://docs.example/accent",
      source: "MDN",
      title: "Accent",
      headings: "",
      text,
      sections: [{ id: "zebra-sec", heading: "Zebra", offset: text.indexOf("zebra") }],
    },
  ]);
  const hit = search(idx, "zebra").results[0];
  assert.ok(hit?.snippet.includes("**zebra**"), hit?.snippet);
  assert.equal(hit?.url, "https://docs.example/accent#zebra-sec");
});

test("sections are sorted before use and encoded ids are not double encoded (M6)", () => {
  const text = "Intro words. Zebra section content follows here with more words for readers.";
  const idx = buildIndex([
    {
      url: "https://docs.example/sec",
      source: "MDN",
      title: "Sec",
      headings: "",
      text,
      sections: [
        { id: "later%20sec", heading: "Later", offset: text.indexOf("Zebra") },
        { id: "early", heading: "Early", offset: 0 },
      ],
    },
  ]);
  assert.equal(search(idx, "zebra").results[0]?.url, "https://docs.example/sec#later%20sec");
});

test("stripBoilerplate cuts the template block, not the topic (L5)", () => {
  const early =
    "Help improve MDN is mentioned early. " + "word ".repeat(40) + "Help improve MDN panel tail secret";
  const cut = stripBoilerplate(early);
  assert.ok(cut.includes("mentioned early"), cut);
  assert.ok(!cut.includes("panel tail"), cut);

  const topic = "was this page helpful? discussion words here. ".repeat(5);
  assert.equal(stripBoilerplate(topic), topic.trim());

  const prefix = "word ".repeat(10);
  const atHalf = prefix + "was this page helpful " + "tail ".repeat(5);
  assert.ok(!stripBoilerplate(atHalf).includes("tail"), "a marker in the latter half cuts");

  const dotted = "İ".repeat(60) + " Help improve MDN tail secret";
  assert.ok(!stripBoilerplate(dotted).includes("tail"), "length-changing lowercase cannot shift the cut");
});

test("brand suffixes strip only as whole segments (L6)", () => {
  const idx = buildIndex([
    page("https://docs.example/1", "MDN", "Promise | MDN", "promise body words here"),
    page("https://docs.example/2", "MDN", "Foo | Reactivity", "foo body words here"),
    page("https://docs.example/3", "MDN", "Bar - Node.jsx", "bar body words here"),
    page("https://docs.example/4", "Vue.js", "Alpha | Vue.js", "alpha body words here"),
  ]);
  assert.equal(idx.postings["mdn"], undefined);
  assert.ok(idx.postings["reactiviti"], "Reactivity is a topic, not the React brand");
  assert.ok(idx.postings["node.jsx"], "Node.jsx is a topic, not the Node.js brand");
  assert.equal(idx.postings["vue.js"], undefined, "a suffix equal to the source is furniture");
});

test("duplicate and empty pages do not distort the corpus (L8)", () => {
  const idx = buildIndex([
    page("https://docs.example/1", "MDN", "One", "zebra content here"),
    page("https://docs.example/1", "MDN", "One again", "zebra other content"),
    page("https://docs.example/2", "MDN", "Two", "zebra content here"),
    page("https://docs.example/3", "MDN", "The", "the and of to in on"),
  ]);
  assert.equal(stats(idx).documents, 1);
  assert.equal(search(idx, "zebra").total, 1);
});

test("source names colliding with Object.prototype are counted (L2)", () => {
  const idx = buildIndex([
    page("https://docs.example/1", "constructor", "One", "zebra content here"),
    page("https://docs.example/2", "__proto__", "Two", "yak content here"),
  ]);
  const s = stats(idx);
  assert.equal(s.sources["constructor"], 1);
  assert.equal(s.sources["__proto__"], 1);
  s.sources["constructor"] = 99;
  assert.equal(stats(idx).sources["constructor"], 1, "stats returns a copy");
});

test("malformed indexes and postings cannot crash or NaN the search (L8)", () => {
  const badVersion = { version: 99, builtAt: "", docs: [], postings: {}, avgLen: 0, sources: {} };
  assert.equal(search(badVersion as never, "zebra").total, 0);
  assert.equal(stats(badVersion as never).documents, 0);
  const malformed = {
    version: 2,
    builtAt: "",
    docs: [{ url: "https://docs.example/1", source: "s", title: "t", text: "zebra", len: Number.NaN }],
    postings: { zebra: [[0, Number.NaN, 0, 1, [0]], [9, 0, 0, 1, [0]], "junk"] },
    avgLen: Number.NaN,
    sources: { s: 1 },
  };
  const out = search(malformed as never, "zebra");
  assert.ok(out.results.every((r) => Number.isFinite(r.score)));
  assert.equal(search(index, "the and of").total, 0);
  assert.ok(search(index, "the and of").timeMs >= 0);
});

test("a version 1 index still answers until it is rebuilt", () => {
  const v1 = {
    version: 1,
    builtAt: "",
    docs: [
      {
        url: "https://docs.example/promise",
        source: "test",
        title: "Promises",
        text: "A promise represents an asynchronous operation.",
        len: 6,
      },
    ],
    postings: { promis: [[0, [0]]] },
    avgLen: 6,
    sources: { test: 1 },
  };
  const out = search(v1 as never, "promise");
  assert.equal(out.total, 1);
  assert.ok(out.results[0]?.snippet.includes("**promise**"));
});
