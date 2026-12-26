import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readBodyCapped,
  crawlSource,
  linkBase,
  normalizeUrl,
  parseRetryAfterMs,
  validateSource,
  withinAllowedPrefix,
  type CrawledPage,
  type Source,
} from "../src/crawler.ts";

test("withinAllowedPrefix requires a path boundary after a slash-less prefix", () => {
  const prefix = "https://developer.mozilla.org/en-US/docs/Web";
  assert.equal(withinAllowedPrefix("https://developer.mozilla.org/en-US/docs/Web", prefix), true);
  assert.equal(
    withinAllowedPrefix("https://developer.mozilla.org/en-US/docs/Web/JavaScript", prefix),
    true,
  );
  // Sibling trees share the string prefix but are outside the scope.
  assert.equal(
    withinAllowedPrefix("https://developer.mozilla.org/en-US/docs/WebAssembly/Concepts", prefix),
    false,
  );
  assert.equal(
    withinAllowedPrefix("https://developer.mozilla.org/en-US/docs/WebGL/Concepts", prefix),
    false,
  );
  // A trailing-slash prefix behaves as a plain prefix, as before.
  assert.equal(withinAllowedPrefix("https://example.com/docs/a", "https://example.com/docs/"), true);
  assert.equal(withinAllowedPrefix("https://example.com/other", "https://example.com/docs/"), false);
  // The slash-less directory itself is inside a trailing-slash prefix.
  assert.equal(withinAllowedPrefix("https://nodejs.org/api", "https://nodejs.org/api/"), true);
  assert.equal(withinAllowedPrefix("https://nodejs.org/apis", "https://nodejs.org/api/"), false);
});

test("readBodyCapped returns a small body in full", async () => {
  const res = new Response("hello world");
  assert.equal(await readBodyCapped(res, 1000), "hello world");
});

test("readBodyCapped rejects a body whose content-length already exceeds the cap", async () => {
  const res = new Response("x".repeat(200), {
    headers: { "content-length": "200" },
  });
  assert.equal(await readBodyCapped(res, 100), null);
});

test("readBodyCapped aborts a streamed body once it passes the cap", async () => {
  const chunk = new TextEncoder().encode("y".repeat(60));
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk); // endless 60-byte chunks
    },
  });
  const res = new Response(stream);
  assert.equal(await readBodyCapped(res, 100), null);
});

const DOC_HTML = `<html><head><title>Doc</title></head><body><main>
<p>${"Documentation text that is comfortably over the stub threshold. ".repeat(6)}</p>
</main></body></html>`;

const DOC_SOURCE: Source = {
  name: "test",
  seed: "https://example.com/docs/",
  allowedPrefix: "https://example.com/docs/",
  maxPages: 10,
};

function stubFetch(handler: (url: string) => Response) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    return handler(url);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test("crawlSource skips a redirect that leaves the allowed prefix", async () => {
  const restore = stubFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.net/docs/page" },
      }),
  );
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 0);
    assert.equal(pages.length, 0);
  } finally {
    restore();
  }
});

test("crawlSource follows an in-prefix redirect and stores the page under the final URL", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs/final") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response(null, {
      status: 301,
      headers: { location: "/docs/final" },
    });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 1);
    assert.equal(pages.length, 1);
    assert.equal(pages[0]?.url, "https://example.com/docs/final");
  } finally {
    restore();
  }
});

// S2 regression: the page cap must bound TOTAL fetches, not only
// successful pages. Ported from the verdict probe (hub plus 1000 stubs,
// maxPages 5 previously performed 1001 fetches).
const LONG = "Documentation text that is comfortably over the stub threshold. ".repeat(6);

function stubFetchCounting(handler: (url: string) => Response) {
  const original = globalThis.fetch;
  let pageFetches = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    pageFetches++;
    return handler(url);
  }) as typeof fetch;
  return {
    count: () => pageFetches,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("crawlSource bounds total fetches at maxPages when pages are stubs (S2)", async () => {
  const N = 1000;
  const stubLinks = Array.from({ length: N }, (_, i) => `<a href="/docs/stub${i}">s${i}</a>`).join("");
  const hub = `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${stubLinks}</main></body></html>`;
  const stub = `<html><head><title>Stub</title></head><body><main><p>tiny</p></main></body></html>`;
  const stubbed = stubFetchCounting((url) =>
    url === "https://example.com/docs"
      ? new Response(hub, { headers: { "content-type": "text/html" } })
      : new Response(stub, { headers: { "content-type": "text/html" } }),
  );
  try {
    const source: Source = {
      name: "s2",
      seed: "https://example.com/docs/",
      allowedPrefix: "https://example.com/docs/",
      maxPages: 5,
    };
    const fetched = await crawlSource(source, {}, { delayMs: 0, concurrency: 2 });
    assert.equal(fetched, 1); // only the hub is a successful page
    // Exact bound: attempts are capped at maxPages, so exactly 5 fetches
    // (the hub plus 4 stubs) happen instead of the previous 1001.
    assert.equal(stubbed.count(), 5);
  } finally {
    stubbed.restore();
  }
});

test("crawlSource bounds total fetches at maxPages when pages return 404 (S2)", async () => {
  const N = 300;
  const links = Array.from({ length: N }, (_, i) => `<a href="/docs/missing${i}">m${i}</a>`).join("");
  const hub = `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${links}</main></body></html>`;
  const stubbed = stubFetchCounting((url) =>
    url === "https://example.com/docs"
      ? new Response(hub, { headers: { "content-type": "text/html" } })
      : new Response("not found", { status: 404, headers: { "content-type": "text/html" } }),
  );
  try {
    const source: Source = {
      name: "s2b",
      seed: "https://example.com/docs/",
      allowedPrefix: "https://example.com/docs/",
      maxPages: 5,
    };
    const fetched = await crawlSource(source, {}, { delayMs: 0, concurrency: 2 });
    assert.equal(fetched, 1);
    // Exact bound: exactly 5 fetches (the hub plus 4 misses) instead of
    // the previous 301.
    assert.equal(stubbed.count(), 5);
  } finally {
    stubbed.restore();
  }
});

test("crawlSource does not follow a redirect into a robots-disallowed path (SEC1)", async () => {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nDisallow: /docs/secret/\n", { status: 200 });
    }
    if (url === "https://example.com/docs/secret/page") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response(null, { status: 302, headers: { location: "/docs/secret/page" } });
  }) as typeof fetch;
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 0);
    assert.equal(pages.length, 0);
    assert.ok(
      !requested.includes("https://example.com/docs/secret/page"),
      "the disallowed redirect target must never be fetched",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("crawlSource stores a redirect target only once when two URLs alias to it (K6)", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p><a href="/docs/a">a</a><a href="/docs/b">b</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    if (url === "https://example.com/docs/final") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response(null, { status: 302, headers: { location: "/docs/final" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 2); // the hub plus the shared final page, once
    assert.equal(pages.length, 2);
    assert.equal(pages.filter((p) => p.url === "https://example.com/docs/final").length, 1);
  } finally {
    restore();
  }
});

test("crawlSource worker pool fetches concurrently, not serially (K1)", async () => {
  // Every page fetch takes 60 ms; the seed links to 4 leaves. A working
  // pool of 2 must overlap fetches (max in flight >= 2); the old pool
  // exited on the empty seed queue and never exceeded 1.
  let inFlight = 0;
  let maxInFlight = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 60));
    inFlight--;
    if (url === "https://example.com/docs") {
      const links = [1, 2, 3, 4].map((i) => `<a href="/docs/leaf${i}">l${i}</a>`).join("");
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${links}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    const fetched = await crawlSource(DOC_SOURCE, {}, { delayMs: 0, concurrency: 2 });
    assert.equal(fetched, 5);
    assert.ok(maxInFlight >= 2, `expected concurrent fetches, max in flight was ${maxInFlight}`);
  } finally {
    globalThis.fetch = original;
  }
});

test("crawlSource logs the URL and cause when a fetch keeps failing (V3)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    throw new Error("connection refused");
  }) as typeof fetch;
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const fetched = await crawlSource(DOC_SOURCE, {}, { delayMs: 0 });
    assert.equal(fetched, 0);
    assert.ok(
      errors.some((line) => line.includes("https://example.com/docs") && line.includes("connection refused")),
      `expected a logged failure naming the URL and cause, got: ${errors.join(" | ")}`,
    );
  } finally {
    globalThis.fetch = original;
    console.error = originalError;
  }
});

test("crawlSource resolves relative links against the seed directory, not the slash-less normalised seed (K2)", async () => {
  const pageWith = (links: string[]) =>
    `<html><head><title>Doc</title></head><body><main><p>${"Documentation text that is comfortably over the stub threshold. ".repeat(6)}</p>${links.map((l) => `<a href="${l}">x</a>`).join("")}</main></body></html>`;
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(pageWith(["assert.html", "sub/"]), {
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://example.com/docs/assert.html") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    if (url === "https://example.com/docs/sub") {
      return new Response(pageWith(["leaf.html"]), {
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://example.com/docs/sub/leaf.html") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response("nope", { status: 404 });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    const urls = pages.map((p) => p.url).sort();
    assert.equal(fetched, 4);
    assert.deepEqual(urls, [
      "https://example.com/docs",
      "https://example.com/docs/assert.html",
      "https://example.com/docs/sub",
      "https://example.com/docs/sub/leaf.html",
    ]);
  } finally {
    restore();
  }
});

test("crawlSource stores a direct 200 response under its own URL", async () => {
  const restore = stubFetch(
    () => new Response(DOC_HTML, { headers: { "content-type": "text/html" } }),
  );
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 1);
    assert.equal(pages[0]?.url, "https://example.com/docs");
  } finally {
    restore();
  }
});

test("crawlSource spaces request starts even when workers start together", async () => {
  const starts: number[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    starts.push(Date.now());
    if (url === "https://example.com/docs") {
      const links = [1, 2, 3].map((i) => `<a href="/docs/leaf${i}">l${i}</a>`).join("");
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${links}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    await crawlSource(DOC_SOURCE, {}, { delayMs: 60, concurrency: 2 });
    assert.equal(starts.length, 4);
    for (let i = 1; i < starts.length; i++) {
      assert.ok((starts[i] ?? 0) - (starts[i - 1] ?? 0) >= 50, `starts too close: ${starts}`);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("a resumed crawl does not spend its cap re-traversing stored pages", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p><a href="/docs/a">a</a><a href="/docs/b">b</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const source: Source = { ...DOC_SOURCE, maxPages: 2 };
    const fetched = await crawlSource(
      source,
      {
        alreadyHave: new Set(["https://example.com/docs", "https://example.com/docs/a"]),
        onPage: (p) => pages.push(p),
      },
      { delayMs: 0, concurrency: 2 },
    );
    assert.equal(fetched, 1);
    assert.deepEqual(pages.map((p) => p.url), ["https://example.com/docs/b"]);
  } finally {
    restore();
  }
});

test("crawlSource follows a redirect to the slash form of a directory seed", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs/") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response(null, { status: 301, headers: { location: "/docs/" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 1);
    assert.equal(pages[0]?.url, "https://example.com/docs");
  } finally {
    restore();
  }
});

// Lane A regression tests (A2, A3, A15): prefix escape, seed and
// option validation, normalisation duplicates.
test("encoded separators cannot escape the allowed prefix (A2)", () => {
  const prefix = "https://example.com/docs/";
  for (const url of [
    "https://example.com/docs/..%2fprivate",
    "https://example.com/docs/%2e%2e%2fprivate",
    "https://example.com/docs/..;/admin",
    "https://example.com/docs/%252e%252e%252fprivate",
    "https://example.com/docs/a%5cb",
    "https://example.com/docs/a;b",
  ]) {
    assert.equal(normalizeUrl(url), null, url);
    assert.equal(withinAllowedPrefix(url, prefix), false, url);
  }
  assert.equal(withinAllowedPrefix("https://example.com/docs/page", prefix), true);
});

test("crawlSource rejects a seed outside the prefix and bad options (A3)", async () => {
  await assert.rejects(
    crawlSource({ ...DOC_SOURCE, seed: "https://example.com/other/" }, {}, { delayMs: 0 }),
    /outside the allowed prefix/,
  );
  await assert.rejects(
    crawlSource({ ...DOC_SOURCE, seed: "https://user:pass@example.com/docs/" }, {}, { delayMs: 0 }),
    /bad seed URL/,
  );
  await assert.rejects(crawlSource(DOC_SOURCE, {}, { concurrency: 0 }), /concurrency/);
  await assert.rejects(crawlSource(DOC_SOURCE, {}, { concurrency: Infinity }), /concurrency/);
  await assert.rejects(
    crawlSource({ ...DOC_SOURCE, maxPages: Number.NaN }, {}, { delayMs: 0 }),
    /maxPages/,
  );
  await assert.rejects(crawlSource(DOC_SOURCE, {}, { delayMs: Number.NaN }), /delayMs/);
  await assert.rejects(crawlSource(DOC_SOURCE, {}, { delayMs: -1 }), /delayMs/);
  assert.throws(
    () => validateSource({ ...DOC_SOURCE, allowedPrefix: "https://example.com/docs/?x=1" }),
    /allowedPrefix/,
  );
  assert.equal(normalizeUrl("https://user@example.com/docs/page"), null);
});

test("normalizeUrl dedupes slash, query order, escapes and tracking case (A15)", () => {
  assert.equal(normalizeUrl("https://example.com/docs/?a=1"), "https://example.com/docs?a=1");
  assert.equal(
    normalizeUrl("https://example.com/docs/page?b=2&a=1"),
    normalizeUrl("https://example.com/docs/page?a=1&b=2"),
  );
  assert.equal(normalizeUrl("https://example.com/%7Euser/%41"), "https://example.com/~user/A");
  assert.equal(
    normalizeUrl("https://example.com/docs/page?UTM_SOURCE=x&a=1"),
    "https://example.com/docs/page?a=1",
  );
  // ref and source can select content, so they are kept.
  assert.equal(
    normalizeUrl("https://example.com/docs/page?source=api"),
    "https://example.com/docs/page?source=api",
  );
  // Link resolution follows the served URL, extensionless or dotted.
  assert.equal(linkBase("https://example.com/learn/route"), "https://example.com/learn/route");
  assert.equal(linkBase("https://example.com/v1.2/guide"), "https://example.com/v1.2/guide");
  assert.equal(linkBase("https://example.com/docs/"), "https://example.com/docs/");
});

// Lane A regression tests (A4, A5, A6): every request is spaced and
// counted, crawl-delay and Retry-After are honoured.
test("redirect hops are spaced and counted against maxPages (A4, A5)", async () => {
  const starts: number[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    starts.push(Date.now());
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url === "https://example.com/docs/final") {
      return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
    }
    return new Response(null, { status: 301, headers: { location: "/docs/final" } });
  }) as typeof fetch;
  try {
    const fetched = await crawlSource(DOC_SOURCE, {}, { delayMs: 60 });
    assert.equal(fetched, 1);
    assert.equal(starts.length, 3); // robots, seed, redirect hop
    for (let i = 1; i < starts.length; i++) {
      assert.ok((starts[i] ?? 0) - (starts[i - 1] ?? 0) >= 50, `starts too close: ${starts}`);
    }
    // With a budget of one request, the redirect target is never fetched.
    starts.length = 0;
    const capped = await crawlSource({ ...DOC_SOURCE, maxPages: 1 }, {}, { delayMs: 0 });
    assert.equal(capped, 0);
    assert.equal(starts.length, 2); // robots plus the seed request only
  } finally {
    globalThis.fetch = original;
  }
});

test("a retry spends request budget and does not run past it (A5)", async () => {
  let pageFetches = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    pageFetches++;
    throw new Error("connection refused");
  }) as typeof fetch;
  try {
    const fetched = await crawlSource({ ...DOC_SOURCE, maxPages: 1 }, {}, { delayMs: 0 });
    assert.equal(fetched, 0);
    assert.equal(pageFetches, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("crawl-delay from robots.txt spaces the seed fetch (A6)", async () => {
  const starts: number[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    starts.push(Date.now());
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nCrawl-delay: 0.08\n", { status: 200 });
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    assert.equal(await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }), 1);
    assert.equal(starts.length, 2);
    assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 70, `seed too soon after robots: ${starts}`);
  } finally {
    globalThis.fetch = original;
  }
});

test("429 with Retry-After pauses and requeues instead of skipping (A6)", async () => {
  let pageFetches = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    pageFetches++;
    if (pageFetches === 1) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    assert.equal(await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }), 1);
    assert.equal(pageFetches, 2);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("9999"), 60000);
  assert.equal(parseRetryAfterMs(null), 1000);
  const now = Date.parse("Wed, 01 Jan 2025 00:00:00 GMT");
  assert.equal(parseRetryAfterMs("Wed, 01 Jan 2025 00:00:05 GMT", now), 5000);
});

// Lane A regression tests (A9, A10, A11, A17, A19): stub traversal,
// disallowed queue fill, hook failure, resume cap, zero-page reasons.
test("a stub hub still leads the crawl to its links (A9)", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>tiny</p><a href="/docs/leaf">leaf</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 1);
    assert.deepEqual(pages.map((p) => p.url), ["https://example.com/docs/leaf"]);
  } finally {
    restore();
  }
});

test("robots-disallowed links do not fill the queue ahead of valid ones (A10)", async () => {
  const original = globalThis.fetch;
  const disallowed = Array.from({ length: 20 }, (_, i) => `<a href="/docs/secret/${i}">s</a>`).join("");
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nDisallow: /docs/secret/\n", { status: 200 });
    }
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${disallowed}<a href="/docs/valid">v</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(
      { ...DOC_SOURCE, maxPages: 3 },
      { onPage: (p) => pages.push(p) },
      { delayMs: 0 },
    );
    assert.equal(fetched, 2);
    assert.ok(pages.some((p) => p.url === "https://example.com/docs/valid"));
  } finally {
    globalThis.fetch = original;
  }
});

test("an onPage failure stops the source cleanly and surfaces once (A11)", async () => {
  const stubbed = stubFetchCounting((url) => {
    if (url === "https://example.com/docs") {
      const links = [1, 2, 3, 4].map((i) => `<a href="/docs/leaf${i}">l</a>`).join("");
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>${links}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  });
  try {
    await assert.rejects(
      crawlSource(
        DOC_SOURCE,
        {
          onPage: () => {
            throw new Error("ENOSPC: no space left on device");
          },
        },
        { delayMs: 0, concurrency: 2 },
      ),
      /storing .* failed: ENOSPC/,
    );
    // The crawl stopped at the failed store instead of fetching on.
    assert.ok(stubbed.count() <= 2, `fetched ${stubbed.count()} pages after the hook failed`);
  } finally {
    stubbed.restore();
  }
});

test("an onProgress failure does not kill the crawl (A11)", async () => {
  const restore = stubFetch(
    () => new Response(DOC_HTML, { headers: { "content-type": "text/html" } }),
  );
  try {
    const fetched = await crawlSource(
      DOC_SOURCE,
      {
        onProgress: () => {
          throw new Error("logger broke");
        },
      },
      { delayMs: 0 },
    );
    assert.equal(fetched, 1);
  } finally {
    restore();
  }
});

test("stored pages redirecting to new pages cannot exceed the cap (A17)", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p><a href="/docs/a">a</a><a href="/docs/b">b</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    if (url === "https://example.com/docs/a") {
      return new Response(null, { status: 301, headers: { location: "/docs/new-a" } });
    }
    if (url === "https://example.com/docs/b") {
      return new Response(null, { status: 301, headers: { location: "/docs/new-b" } });
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(
      { ...DOC_SOURCE, maxPages: 1 },
      {
        alreadyHave: new Set([
          "https://example.com/docs",
          "https://example.com/docs/a",
          "https://example.com/docs/b",
          "https://other.example.net/unrelated",
        ]),
        onPage: (p) => pages.push(p),
      },
      { delayMs: 0, concurrency: 2 },
    );
    assert.equal(fetched, 1);
    assert.equal(pages.length, 1);
  } finally {
    restore();
  }
});

test("a robots-disallowed seed logs why the source fetched nothing (A19)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nDisallow: /docs/\n", { status: 200 });
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    assert.equal(await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }), 0);
    assert.ok(
      logs.some((line) => line.includes("disallowed by robots.txt")),
      `expected a reason log, got: ${logs.join(" | ")}`,
    );
  } finally {
    globalThis.fetch = original;
    console.log = originalLog;
  }
});

// Lane A regression tests (A15, A16): meta robots, base href, content
// type and charset handling, redirect status set, skip extensions.
test("meta robots noindex and nofollow are honoured (A15)", async () => {
  const restore = stubFetch((url) => {
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title><meta name="robots" content="noindex"></head><body><main><p>${LONG}</p><a href="/docs/leaf">leaf</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  });
  try {
    const pages: CrawledPage[] = [];
    const fetched = await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 });
    assert.equal(fetched, 1);
    assert.deepEqual(pages.map((p) => p.url), ["https://example.com/docs/leaf"]);
  } finally {
    restore();
  }
});

test("a base href changes where relative links resolve (A15)", async () => {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title><base href="/docs/sub/"></head><body><main><p>${LONG}</p><a href="leaf">leaf</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    await crawlSource(DOC_SOURCE, {}, { delayMs: 0 });
    assert.ok(requested.includes("https://example.com/docs/sub/leaf"), requested.join(", "));
  } finally {
    globalThis.fetch = original;
  }
});

test("content type is matched exactly, xhtml and sniffed html pass (A16)", async () => {
  const cases: { type: string | null; body: string; fetched: number }[] = [
    { type: "application/xhtml+xml; charset=utf-8", body: DOC_HTML, fetched: 1 },
    { type: "text/html-malicious", body: DOC_HTML, fetched: 0 },
    { type: null, body: DOC_HTML, fetched: 1 },
    { type: null, body: "plain text, not html at all, ".repeat(20), fetched: 0 },
  ];
  for (const c of cases) {
    const restore = stubFetch(() =>
      c.type
        ? new Response(c.body, { headers: { "content-type": c.type } })
        : // A byte body carries no default content-type header.
          new Response(new TextEncoder().encode(c.body)),
    );
    try {
      assert.equal(
        await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }),
        c.fetched,
        `content-type ${c.type}`,
      );
    } finally {
      restore();
    }
  }
});

test("a declared non-UTF-8 charset decodes the page text (A16)", async () => {
  const text = "Café documentation text that is comfortably over the stub threshold. ".repeat(6);
  const html = `<html><head><title>Café</title></head><body><main><p>${text}</p></main></body></html>`;
  const bytes = new Uint8Array([...html].map((ch) => ch.charCodeAt(0) & 0xff));
  const restore = stubFetch(
    () =>
      new Response(bytes, {
        headers: { "content-type": "text/html; charset=iso-8859-1" },
      }),
  );
  try {
    const pages: CrawledPage[] = [];
    assert.equal(
      await crawlSource(DOC_SOURCE, { onPage: (p) => pages.push(p) }, { delayMs: 0 }),
      1,
    );
    assert.ok(pages[0]?.text.includes("Café"), pages[0]?.text.slice(0, 80));
  } finally {
    restore();
  }
});

test("only real redirect statuses are followed (A16)", async () => {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response(null, { status: 304, headers: { location: "/docs/other" } });
  }) as typeof fetch;
  try {
    assert.equal(await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }), 0);
    assert.ok(!requested.includes("https://example.com/docs/other"), requested.join(", "));
  } finally {
    globalThis.fetch = original;
  }
});

test("binary extensions are skipped, html at a .json URL is crawled (A16)", async () => {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    if (url === "https://example.com/docs") {
      return new Response(
        `<html><head><title>Hub</title></head><body><main><p>${LONG}</p>` +
          `<a href="/docs/notes.txt">t</a><a href="/docs/song.mp3">m</a>` +
          `<a href="/docs/data.json">j</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(DOC_HTML, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    assert.equal(await crawlSource(DOC_SOURCE, {}, { delayMs: 0 }), 2);
    assert.ok(
      !requested.some((u) => u.endsWith("/notes.txt") || u.endsWith("/song.mp3")),
      requested.join(", "),
    );
    assert.ok(requested.includes("https://example.com/docs/data.json"));
  } finally {
    globalThis.fetch = original;
  }
});
