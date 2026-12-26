import { test } from "node:test";
import assert from "node:assert/strict";
import { stem, tokenize, extractPage, decodeEntities } from "../src/text.ts";

test("stem merges common inflections of the same word", () => {
  assert.equal(stem("promises"), stem("promise"));
  assert.equal(stem("promising"), stem("promise"));
  assert.equal(stem("arrays"), stem("array"));
  assert.equal(stem("running"), "run");
});

test("tokenize lowercases, stems and drops stopwords", () => {
  const tokens = tokenize("How do Promises work in JavaScript?");
  assert.ok(tokens.includes("promis"));
  assert.ok(tokens.includes("javascript"));
  assert.ok(!tokens.includes("how"));
  assert.ok(!tokens.includes("do"));
});

test("tokenize keeps C++ and C# as searchable terms (K3)", () => {
  assert.ok(tokenize("C++").includes("cpp"));
  assert.ok(tokenize("C#").includes("csharp"));
  assert.ok(tokenize("How does C++ work").includes("cpp"));
  assert.ok(tokenize("C# generics").includes("csharp"));
});

test("extractPage finds unquoted hrefs (Node.js docs style)", () => {
  const html = `<html><head><title>Index</title></head><body><main>
  <a class=nav-assert href=assert.html>Assertion testing</a>
  <a href='single.html'>Single quoted</a>
  <p>${"Documentation text that is comfortably over the stub threshold. ".repeat(6)}</p>
  </main></body></html>`;
  const page = extractPage(html, "https://nodejs.org/api/");
  assert.ok(page.links.some((l) => l === "https://nodejs.org/api/assert.html"));
  assert.ok(page.links.some((l) => l === "https://nodejs.org/api/single.html"));
});

test("decodeEntities substitutes U+FFFD for out-of-range code points (Q-ADV-5)", () => {
  assert.equal(decodeEntities("a &#1114112; b"), "a � b");
  assert.equal(decodeEntities("a &#x110000; b"), "a � b");
  assert.equal(decodeEntities("a &#999999999; b"), "a � b");
  // Valid entities still decode, including the maximum valid code point.
  assert.equal(decodeEntities("&#65;&#x42;"), "AB");
  assert.equal(decodeEntities("&#1114111;"), String.fromCodePoint(0x10ffff));
});

test("decodeEntities substitutes U+FFFD for lone surrogate entities (Q-ADV-6)", () => {
  for (const entity of ["&#xD800;", "&#xDFFF;", "&#55296;", "&#57343;"]) {
    const out = decodeEntities(entity);
    assert.equal(out, "�", entity);
    assert.ok(!/[\uD800-\uDFFF]/.test(out), `${entity} must not emit a lone surrogate`);
  }
  // A real astral character written as one entity still decodes.
  assert.equal(decodeEntities("&#128512;"), "😀");
  assert.equal(decodeEntities("&#x1F600;"), "😀");
});

test("decodeEntities decodes common named entities (K4)", () => {
  assert.equal(
    decodeEntities("Tom &amp; Jerry &mdash; &copy; 2026 &rsquo;til &hellip;"),
    "Tom & Jerry — © 2026 ’til …",
  );
  assert.equal(decodeEntities("&ldquo;quoted&rdquo; &ndash; &trade;"), "“quoted” – ™");
});

test("decodeEntities never double-decodes (K5)", () => {
  assert.equal(decodeEntities("&#38;lt; should stay literal &lt;"), "&lt; should stay literal <");
  assert.equal(decodeEntities("&amp;lt;"), "&lt;");
  assert.equal(decodeEntities("&#38;#60;"), "&#60;");
});

test("extractPage survives a page containing an out-of-range entity", () => {
  const html = `<html><head><title>Bad entity</title></head><body><main>
  <p>Broken entity &#1114112; and hex &#x110000; in otherwise normal text. ${"Documentation text that is comfortably over the stub threshold. ".repeat(6)}</p>
  </main></body></html>`;
  const page = extractPage(html, "https://example.com/docs/page");
  assert.ok(page.text.includes("otherwise normal text"));
});

test("extractPage strips script and style bodies with whitespace in the end tag (Q-ADV-7)", () => {
  const wrap = (inner: string) =>
    `<html><head><title>T</title></head><body><main><p>real page content for extraction</p>${inner}</main></body></html>`;
  for (const [html, secret] of [
    [wrap(`<script>SECRETSCRIPT</script >`), "SECRETSCRIPT"],
    [wrap(`<script>SECRETSCRIPT</script\n>`), "SECRETSCRIPT"],
    [wrap(`<style>SECRETSTYLE</style\t>`), "SECRETSTYLE"],
    [wrap(`<style>SECRETSTYLE</style >`), "SECRETSTYLE"],
  ] as const) {
    const page = extractPage(html, "https://example.com/");
    assert.ok(!page.text.includes(secret), `leaked: ${secret}`);
    assert.ok(page.text.includes("real page content"), "real content must survive");
  }
});

test("extractPage drops an unclosed script or style body entirely (Q-ADV-7)", () => {
  const big = "x".repeat(100_000);
  const scriptPage = extractPage(
    `<html><head><title>T</title></head><body><main><p>real page content</p><script>${big}`,
    "https://example.com/",
  );
  assert.ok(scriptPage.text.includes("real page content"));
  assert.ok(scriptPage.text.length < 1000, `unclosed script leaked ${scriptPage.text.length} chars`);
  const stylePage = extractPage(
    `<html><head><title>T</title></head><body><main><p>real page content</p><style>${big}`,
    "https://example.com/",
  );
  assert.ok(stylePage.text.length < 1000, `unclosed style leaked ${stylePage.text.length} chars`);
  // A normally closed script still strips, and following text survives.
  const closed = extractPage(
    `<html><head><title>T</title></head><body><main><script>var a = 1;</script><p>after script content</p></main></body></html>`,
    "https://example.com/",
  );
  assert.ok(closed.text.includes("after script content"));
  assert.ok(!closed.text.includes("var a"));
});

test("extractPage pulls title, main text, headings and links", () => {
  const html = `<!doctype html><html><head><title>Promise | MDN</title></head>
  <body><nav>navigation junk that should mostly be ignored</nav>
  <main><h1>Promise</h1><p>A Promise is an object representing the eventual
  completion or failure of an asynchronous operation and its resulting value.
  This page explains how promises work in practice, with examples.</p>
  <a href="/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all">Promise.all</a>
  </main><footer>footer text</footer></body></html>`;
  const page = extractPage(html, "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise");
  assert.equal(page.title, "Promise | MDN");
  assert.ok(page.text.includes("asynchronous operation"));
  assert.ok(page.headings.includes("Promise"));
  assert.ok(
    page.links.some((l) => l.endsWith("/Promise/all")),
    "relative link resolved against the page URL",
  );
});

test("tokenize folds accents and keeps single-letter languages", () => {
  assert.deepEqual(tokenize("café"), tokenize("cafe"));
  assert.ok(tokenize("the C language and R").includes("c"));
  assert.ok(tokenize("the C language and R").includes("r"));
});

test("extractPage captures section ids and offsets in text order", () => {
  const html = `<html><head><title>Errors</title></head><body><main>
  <h1>Errors</h1><p>Intro about errors in general terms here.</p>
  <h2 id="common-errors">Common errors</h2><p>Things break in known ways.</p>
  <h3><a id="err_socket_closed" href="#err_socket_closed"></a>Socket closed</h3>
  <p>The socket closed before the reply arrived.</p>
  <h2>No anchor here</h2><p>Plain section without an id.</p>
  </main></body></html>`;
  const page = extractPage(html, "https://docs.example/errors");
  assert.deepEqual(
    page.sections.map((s) => s.id),
    ["common-errors", "err_socket_closed"],
  );
  const socket = page.sections[1];
  assert.ok(socket);
  assert.equal(socket.heading, "Socket closed");
  assert.ok(page.text.slice(socket.offset).startsWith("Socket closed"));
  assert.ok((page.sections[0]?.offset ?? 0) < socket.offset);
});

test("stem keeps each inflection family together without over-merging (M4)", () => {
  const families: string[][] = [
    ["study", "studies"],
    ["family", "families"],
    ["apply", "applies"],
    ["use", "used", "using", "uses"],
    ["hope", "hoped", "hoping"],
    ["go", "goes", "going"],
    ["analysis", "analyses"],
    ["happy", "happily"],
    ["promise", "promises", "promising"],
    ["run", "running"],
    ["stop", "stopped"],
  ];
  for (const family of families) {
    const stems = new Set(family.map(stem));
    assert.equal(stems.size, 1, `${family.join("/")} -> ${[...stems].join(",")}`);
  }
  assert.equal(stem("string"), "string");
  assert.equal(stem("ceiling"), "ceiling");
  assert.equal(stem("news"), "news");
  assert.equal(stem("class"), "class");
  assert.equal(stem("reply"), stem("replies"));
});

test("tokenize splits identifiers and keeps exact forms (M4)", () => {
  assert.ok(tokenize("useEffect").includes("useeffect"));
  assert.ok(tokenize("useEffect").includes("use"));
  assert.ok(tokenize("useEffect").includes("effect"));
  assert.ok(tokenize("XMLHttpRequest").includes("xml"));
  assert.ok(tokenize("XMLHttpRequest").includes("http"));
  assert.ok(tokenize("ERR_SOCKET_CLOSED").includes("err_socket_closed"));
  assert.ok(tokenize("ERR_SOCKET_CLOSED").includes("socket"));
  assert.ok(tokenize("node.js").includes("node.js"));
  assert.ok(tokenize("node.js").includes("js"));
  assert.ok(tokenize("3.14").includes("3.14"));
  assert.ok(tokenize("v1.2.12").includes("v1.2.12"));
  assert.ok(tokenize("F#").includes("fsharp"));
  assert.ok(tokenize(".NET").includes("dotnet"));
  assert.ok(!tokenize(".NET").includes("net"), ".NET is not the word net");
  assert.ok(!tokenize("abc++").includes("cpp"), "abc++ is not C++");
  assert.ok(!tokenize("abc#").includes("csharp"), "abc# is not C#");
  assert.ok(tokenize("can't").includes("not"));
  assert.ok(tokenize("promise not rejected").includes("not"));
  assert.ok(!tokenize("the x factor").includes("x"), "stray single letters are noise");
});

test("tokenize keeps non-Latin scripts and folds Latin variants (M4)", () => {
  assert.ok(tokenize("привет мир").includes("привет"));
  assert.ok(tokenize("αλφα βήτα").includes("αλφα"));
  assert.ok(tokenize("مرحبا بالعالم").length >= 2);
  assert.ok(tokenize("שלום עולם").length >= 2);
  assert.ok(tokenize("नमस्ते दुनिया").length >= 2);
  assert.ok(tokenize("한국어 문서").includes("한국어"));
  assert.ok(tokenize("中文搜索").includes("中文"));
  assert.ok(tokenize("中文搜索").includes("搜索"));
  assert.deepEqual(tokenize("æther"), tokenize("aether"));
  assert.deepEqual(tokenize("œuvre"), tokenize("oeuvre"));
  assert.deepEqual(tokenize("straße"), tokenize("strasse"));
  assert.deepEqual(tokenize("smør"), tokenize("smor"));
  assert.ok(tokenize("Ｃ＋＋").includes("cpp"), "fullwidth C++ folds");
  assert.ok(tokenize("ﬀ").includes("ff"), "ligatures fold");
});

test("decodeEntities follows browsers for C1, NUL and legacy forms (L7)", () => {
  assert.equal(decodeEntities("&#0;"), "�");
  assert.equal(decodeEntities("&#128;"), "€");
  assert.equal(decodeEntities("&#159;"), "Ÿ");
  assert.equal(decodeEntities("&Tab;x&sol;y &Omega;"), "\tx/y Ω");
  assert.equal(decodeEntities("&amp &copy2026"), "& ©2026");
  assert.equal(decodeEntities("&notit;"), "¬it;");
  assert.equal(
    decodeEntities("?a=1&copy=2", true),
    "?a=1&copy=2",
    "a legacy name before = in an attribute value is not an entity",
  );
  assert.equal(decodeEntities("?a=1&amp;b=2", true), "?a=1&b=2");
});

test("extractPage does not lose content to comments or lookalike tags (M6)", () => {
  const page = extractPage(
    `<html><body><main><!-- <script> --><p>real content here</p>` +
      `<scripts>kept scripts text</scripts><styleguide>kept style text</styleguide>` +
      `<p>tail content</p></main></body></html>`,
    "https://example.com/",
  );
  assert.ok(page.text.includes("real content"), page.text);
  assert.ok(page.text.includes("kept scripts text"), page.text);
  assert.ok(page.text.includes("kept style text"), page.text);
  assert.ok(page.text.includes("tail content"), page.text);
});

test("extractPage drops nested and unclosed boilerplate blocks (M6)", () => {
  for (const html of [
    `<main><p>keep this</p><nav>secret nav text`,
    `<main><nav>outer<nav>inner</nav>still secret</nav><p>keep this</p></main>`,
    `<main><p>keep this</p><header>secret header`,
    `<main><p>keep this</p><footer>secret footer`,
    `<main><p>keep this</p><aside>secret aside`,
    `<main><p>keep this</p><svg><path>secret svg`,
  ]) {
    const page = extractPage(html, "https://example.com/");
    assert.ok(page.text.includes("keep this"), page.text);
    assert.ok(!page.text.includes("secret"), page.text);
  }
  const selfClosing = extractPage(
    `<main><svg/><p>after svg content</p></main>`,
    "https://example.com/",
  );
  assert.ok(selfClosing.text.includes("after svg content"), selfClosing.text);
});

test("extractPage uses every landmark and never duplicates the title (M6)", () => {
  const nested = extractPage(
    `<main><p>outer text</p><main><p>inner text</p></main><p>after inner</p></main>` +
      `<main><p>second main</p></main>`,
    "https://example.com/",
  );
  for (const part of ["outer text", "inner text", "after inner", "second main"]) {
    assert.ok(nested.text.includes(part), nested.text);
  }
  const articles = extractPage(
    `<article><p>first article</p></article><article><p>second article</p></article>`,
    "https://example.com/",
  );
  assert.ok(articles.text.includes("first article"), articles.text);
  assert.ok(articles.text.includes("second article"), articles.text);
  const bare = extractPage(
    `<html><head><title>My Title</title></head><body><p>body words here</p></body></html>`,
    "https://example.com/",
  );
  assert.equal(bare.title, "My Title");
  assert.ok(!bare.text.includes("My Title"), bare.text);
});

test("extractPage reads attributes exactly and links only from the body (M6)", () => {
  const page = extractPage(
    `<html><head><title>T</title><a href="/head-link">h</a></head><body><main>` +
      `<p title="href=/wrong">a < b > c</p>` +
      `<a data-href="/also-wrong" href = "/right?a=1&amp;b=2">r</a>` +
      `<a href="javascript:alert(1)">j</a><a href="mailto:x@example.com">m</a>` +
      `<a href="data:text/html,hi">d</a><script>var s = "<a href='/script-link'>";</script>` +
      `</main></body></html>`,
    "https://example.com/docs/",
  );
  assert.ok(page.text.includes("a < b > c"), page.text);
  assert.deepEqual(page.links, ["https://example.com/right?a=1&b=2"]);
});

test("extractPage section ids come from headings, parents and permalinks (M6)", () => {
  const page = extractPage(
    `<main><h1 id="top">Top heading</h1><p>intro</p>` +
      `<section id="parent-sec"><h2>Parent heading</h2><p>parent body</p></section>` +
      `<h2><a href="#permalink-sec"></a>Permalink heading</h2><p>permalink body</p>` +
      `<h6 data-id="wrong" id="real-h6">Sixth heading</h6><p>sixth body</p>` +
      `<h2 id=unquoted/>Unquoted heading</h2><p>unquoted body</p>` +
      `<h2 id="a&amp;b">Entity heading</h2><p>entity body</p></main>`,
    "https://example.com/",
  );
  assert.deepEqual(
    page.sections.map((s) => s.id),
    ["top", "parent-sec", "permalink-sec", "real-h6", "unquoted", "a&b"],
  );
  for (const sec of page.sections) {
    assert.ok(
      page.text.slice(sec.offset).startsWith(sec.heading),
      `${sec.id} offset lands on its heading: ${page.text.slice(sec.offset, sec.offset + 30)}`,
    );
  }
  assert.deepEqual(page.headings.split("\n"), [
    "Top heading",
    "Parent heading",
    "Permalink heading",
    "Sixth heading",
    "Unquoted heading",
    "Entity heading",
  ]);
});

test("extractPage markers cannot collide with page text (M6)", () => {
  const page = extractPage(
    `<main><h2 id="a">Alpha</h2><p>fake \u00010\u0002 marker text</p>` +
      `<h2 id="b">Beta</h2><p>beta body</p></main>`,
    "https://example.com/",
  );
  assert.deepEqual(page.sections.map((s) => s.id), ["a", "b"]);
  assert.ok(page.text.slice(page.sections[0]?.offset).startsWith("Alpha"), page.text);
  assert.ok(page.text.slice(page.sections[1]?.offset).startsWith("Beta"), page.text);
  assert.ok(!page.text.includes("\u0001"), "no marker survives into the text");
});

test("extractPage honours ARIA landmarks when there is no main element", () => {
  // The Node.js API docs shape: sidebar and content are divs marked
  // only with landmark roles. The sidebar text must not be indexed
  // into every page, but its links are how the crawler discovers the
  // rest of the tree, so they are still returned.
  const page = extractPage(
    `<html><head><title>Buffer</title></head><body>` +
      `<div role=navigation id=column2><ul>` +
      `<li><a href=crypto.html>Crypto</a></li>` +
      `<li><a href=buffer.html>Buffer</a></li></ul></div>` +
      `<div id=column1><header><div id=gtoc>Table of contents ` +
      `<a href=buffer.html#blob>Class: Blob</a>` +
      `<a href=buffer.json>View as JSON</a></div></header>` +
      `<div role=main id=apicontent><h2 id=buffer>Buffer</h2>` +
      `<p>Buffer objects represent a fixed-length sequence of bytes.</p>` +
      `<p>See <a href=fs.html>File system</a> for reading files.</p>` +
      `</div></div></body></html>`,
    "https://nodejs.org/api/buffer.html",
  );
  assert.ok(page.text.includes("fixed-length sequence of bytes"), page.text);
  assert.ok(!page.text.includes("Crypto"), page.text);
  assert.ok(!page.text.includes("Table of contents"), page.text);
  assert.deepEqual(page.headings.split("\n"), ["Buffer"]);
  assert.ok(page.links.includes("https://nodejs.org/api/crypto.html"), page.links.join(","));
  assert.ok(page.links.includes("https://nodejs.org/api/fs.html"), page.links.join(","));
  assert.ok(!page.links.some((l) => l.endsWith(".json")), page.links.join(","));
  assert.equal(page.sections[0]?.id, "buffer");
  assert.ok(page.text.slice(page.sections[0]?.offset).startsWith("Buffer"));
});

test("extractPage strips landmark-role boilerplate inside the body fallback", () => {
  const page = extractPage(
    `<body><div role="banner">Site banner words</div>` +
      `<div role="complementary">Related links words</div>` +
      `<p>Real documentation content about streams and buffers.</p>` +
      `<div role="contentinfo">Footer words</div></body>`,
    "https://example.com/docs/",
  );
  assert.ok(page.text.includes("Real documentation content"), page.text);
  assert.ok(!page.text.includes("banner"), page.text);
  assert.ok(!page.text.includes("Related"), page.text);
  assert.ok(!page.text.includes("Footer"), page.text);
});

test("tokenize is stable across repeats, including CJK pair terms", () => {
  // Surface descriptions are memoised; a cached terms array must not
  // accumulate the CJK pair term on every repeat.
  const first = tokenize("中文搜索 promises useEffect");
  const second = tokenize("中文搜索 promises useEffect");
  assert.deepEqual(second, first);
  const third = tokenize("中");
  assert.deepEqual(third, ["中"]);
});
