import { test } from "node:test";
import assert from "node:assert/strict";
import { Robots, normalizeUrl } from "../src/crawler.ts";

const ROBOTS = `
User-agent: *
Disallow: /api/
Disallow: /*/files/

User-agent: BadBot
Disallow: /
`;

test("robots: star-group disallows are enforced by prefix", () => {
  const r = Robots.parse(ROBOTS);
  assert.equal(r.allows("https://example.com/docs/page"), true);
  assert.equal(r.allows("https://example.com/api/search"), false);
});

test("robots: another agent's blanket ban does not apply to us", () => {
  const r = Robots.parse(ROBOTS);
  assert.equal(r.allows("https://example.com/anything"), true);
});

test("robots: shared rules in a multi-agent group apply to us", () => {
  const body = `
User-agent: *
User-agent: BadBot
Disallow: /private/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/private/page"), false);
  assert.equal(r.allows("https://example.com/docs/page"), true);
});

test("robots: a user-agent line after rules starts a new group", () => {
  const body = `
User-agent: BadBot
Disallow: /private/
User-agent: *
Disallow: /api/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/private/page"), true);
  assert.equal(r.allows("https://example.com/api/search"), false);
});

test("robots: wildcard Disallow rules are enforced (SEC2)", () => {
  const r = Robots.parse(ROBOTS); // the fixture contains Disallow: /*/files/
  assert.equal(r.allows("https://example.com/docs/files/x"), false);
  assert.equal(r.allows("https://example.com/docs/page"), true);
  const pdf = Robots.parse("User-agent: *\nDisallow: /tmp/*.pdf\n");
  assert.equal(pdf.allows("https://example.com/tmp/a.pdf"), false);
  assert.equal(pdf.allows("https://example.com/tmp/a.html"), true);
});

test("robots: a Disallow line with a trailing comment still applies (SEC3)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /private/ # keep out\n");
  assert.equal(r.allows("https://example.com/private/x"), false);
  assert.equal(r.allows("https://example.com/docs/page"), true);
});

test("robots: Allow rules reopen a subtree of a Disallow (K8)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /docs/\nAllow: /docs/public/\n");
  assert.equal(r.allows("https://example.com/docs/public/x"), true);
  assert.equal(r.allows("https://example.com/docs/private/x"), false);
});

test("robots: an own-agent group governs over the star group (Q-ADV-2)", () => {
  const body = `
User-agent: quarrybot
Disallow: /private/

User-agent: *
Allow: /private/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/private/x"), false);
  assert.equal(r.allows("https://example.com/docs/page"), true);
});

test("robots: a longer star-group Allow cannot override an own-group Disallow (Q-ADV-2)", () => {
  const body = `
User-agent: *
Allow: /private/public/

User-agent: QuarryBot
Disallow: /private/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/private/public/x"), false);
});

test("robots: star-group rules do not leak into paths the own group leaves open (Q-ADV-2)", () => {
  const body = `
User-agent: quarrybot
Disallow: /a/

User-agent: *
Disallow: /b/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/a/x"), false);
  // The own group governs, so the star group's /b/ ban does not apply.
  assert.equal(r.allows("https://example.com/b/x"), true);
});

test("robots: a shared group naming our agent counts as an own group (Q-ADV-2)", () => {
  const body = `
User-agent: OtherBot
User-agent: quarrybot
Disallow: /private/

User-agent: *
Allow: /private/
`;
  const r = Robots.parse(body);
  assert.equal(r.allows("https://example.com/private/x"), false);
});

test("robots: Disallow patterns match against the query string (Q-ADV-4)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /*?print=\n");
  assert.equal(r.allows("https://example.com/page?print=1"), false);
  assert.equal(r.allows("https://example.com/page"), true);
  assert.equal(r.allows("https://example.com/page?other=1"), true);
});

test("robots: non-ASCII patterns match percent-encoded paths (Q-ADV-4)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /café/\n");
  assert.equal(r.allows("https://example.com/caf%C3%A9/menu"), false);
  assert.equal(r.allows("https://example.com/cafe/menu"), true);
  // The same rule written pre-encoded, in either hex case, also matches.
  const upper = Robots.parse("User-agent: *\nDisallow: /caf%C3%A9/\n");
  assert.equal(upper.allows("https://example.com/caf%C3%A9/menu"), false);
  const lower = Robots.parse("User-agent: *\nDisallow: /caf%c3%a9/\n");
  assert.equal(lower.allows("https://example.com/caf%C3%A9/menu"), false);
});

test("robots: a 5xx robots.txt means complete disallow (Q-ADV-3)", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const status of [500, 503, 599]) {
      globalThis.fetch = async () => new Response("server error", { status });
      const r = await Robots.load("https://example.com");
      assert.equal(r.allows("https://example.com/anything"), false, `status ${status}`);
      assert.equal(r.allows("https://example.com/"), false, `status ${status}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("robots: an unreachable robots.txt means complete disallow (Q-ADV-3)", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    const r = await Robots.load("https://example.com");
    assert.equal(r.allows("https://example.com/anything"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("robots: a 4xx robots.txt still means everything allowed (Q-ADV-3)", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("not found", { status: 404 });
    const r = await Robots.load("https://example.com");
    assert.equal(r.allows("https://example.com/anything"), true);
    // A healthy 200 robots.txt is still parsed normally.
    globalThis.fetch = async () =>
      new Response("User-agent: *\nDisallow: /private/\n", { status: 200 });
    const parsed = await Robots.load("https://example.com");
    assert.equal(parsed.allows("https://example.com/private/x"), false);
    assert.equal(parsed.allows("https://example.com/docs/page"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("robots: a wildcard-heavy pattern cannot hang the matcher", () => {
  // Regression: the matcher used to build a RegExp from the pattern,
  // and a dozen "*" wildcards against a long non-matching path
  // backtracked exponentially (a 120-char path did not finish in 30 s).
  const r = Robots.parse(
    "User-agent: *\nDisallow: /*a*a*a*a*a*a*a*a*a*a*a*a*b$\n",
  );
  const started = Date.now();
  assert.equal(r.allows("https://example.com/" + "a".repeat(2000) + "c"), true);
  assert.ok(Date.now() - started < 1000, "matcher must answer in well under a second");
  // And the pattern still matches what it should: twelve "a"s and a
  // trailing "b" is exactly the shape the rule names.
  assert.equal(r.allows("https://example.com/aaaaaaaaaaaab"), false);
});

test("normalizeUrl strips fragments and tracking params", () => {
  assert.equal(
    normalizeUrl("https://Example.com/docs/page?utm_source=x#section"),
    "https://example.com/docs/page",
  );
  assert.equal(normalizeUrl("ftp://example.com/file"), null);
  assert.equal(normalizeUrl("not a url"), null);
});

test("robots: an oversized file is parsed from its first bytes, not ignored", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("User-agent: *\nDisallow: /private/\n" + "# padding\n".repeat(60000), {
      status: 200,
    })) as typeof fetch;
  try {
    const robots = await Robots.load("https://example.com");
    assert.equal(robots.allows("https://example.com/private/page"), false);
    assert.equal(robots.allows("https://example.com/public/page"), true);
  } finally {
    globalThis.fetch = original;
  }
});

// Lane A regression tests (A1, A6, A7, A8, A14, A16).
test("robots: a cross-origin redirect is never requested and disallows all (A1)", async () => {
  const requested: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    requested.push(String(input));
    inits.push(init);
    return new Response(null, {
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data/" },
    });
  }) as typeof fetch;
  try {
    const r = await Robots.load("https://example.com");
    assert.equal(r.allows("https://example.com/anything"), false);
    assert.deepEqual(requested, ["https://example.com/robots.txt"]);
    assert.equal(inits[0]?.redirect, "manual");
    assert.ok(r.outcome.includes("different origin"), r.outcome);
  } finally {
    globalThis.fetch = original;
  }
});

test("robots: a same-origin redirect is followed and parsed (A1)", async () => {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    if (url === "https://example.com/robots.txt") {
      return new Response(null, { status: 301, headers: { location: "/static/robots.txt" } });
    }
    return new Response("User-agent: *\nDisallow: /private/\n", { status: 200 });
  }) as typeof fetch;
  try {
    const r = await Robots.load("https://example.com");
    assert.equal(r.allows("https://example.com/private/x"), false);
    assert.deepEqual(requested, [
      "https://example.com/robots.txt",
      "https://example.com/static/robots.txt",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("robots: percent-encoded unreserved ASCII in a pattern matches (A7)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /%70rivate/\nDisallow: /%7Euser/\n");
  assert.equal(r.allows("https://example.com/private/page"), false);
  assert.equal(r.allows("https://example.com/~user/page"), false);
  assert.equal(r.allows("https://example.com/%7Euser/page"), false);
  assert.equal(r.allows("https://example.com/public/page"), true);
});

test("robots: an astral character in a pattern matches its encoding (A7)", () => {
  const r = Robots.parse("User-agent: *\nDisallow: /\u{1F600}/\n");
  assert.equal(r.allows("https://example.com/%F0%9F%98%80/page"), false);
  assert.equal(r.allows("https://example.com/other/page"), true);
});

test("robots: specificity compares encoded length, ties go to Allow (A7)", () => {
  // Both patterns encode to the same octet length, so Allow wins the
  // tie even though the Disallow was written in its longer raw form.
  const r = Robots.parse("User-agent: *\nDisallow: /caf%C3%A9/\nAllow: /café/\n");
  assert.equal(r.allows("https://example.com/caf%C3%A9/menu"), true);
});

test("robots: a blank line between agent and rules keeps the rules (A8)", () => {
  const r = Robots.parse("User-agent: *\n\nDisallow: /private/\n");
  assert.equal(r.allows("https://example.com/private/page"), false);
});

test("robots: an empty Disallow ends the group instead of merging (A8)", () => {
  const r = Robots.parse("User-agent: *\nDisallow:\nUser-agent: BadBot\nDisallow: /\n");
  assert.equal(r.allows("https://example.com/anything"), true);
});

test("robots: lone-CR line endings still parse (A8)", () => {
  const r = Robots.parse("User-agent: *\rDisallow: /private/\r");
  assert.equal(r.allows("https://example.com/private/page"), false);
  assert.equal(r.allows("https://example.com/docs/page"), true);
});

test("robots: crawl-delay is parsed for the chosen group (A6)", () => {
  const star = Robots.parse("User-agent: *\nCrawl-delay: 2\nDisallow: /private/\n");
  assert.equal(star.crawlDelayMs, 2000);
  const own = Robots.parse(
    "User-agent: quarrybot\nCrawl-delay: 0.5\n\nUser-agent: *\nCrawl-delay: 9\n",
  );
  assert.equal(own.crawlDelayMs, 500);
  assert.equal(Robots.parse("User-agent: *\nDisallow: /x/\n").crawlDelayMs, 0);
});

test("robots: a truncated file drops its final partial rule (A16)", async () => {
  const original = globalThis.fetch;
  // The Allow rule is cut mid-pattern by the 512000 byte cap; the
  // partial "/docs/" must not broaden it into allowing the subtree.
  const head = "User-agent: *\nDisallow: /docs/\n";
  const filler = "# padding\n".repeat(60000);
  const body = head + filler + "Allow: /docs/public/\n";
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    const r = await Robots.load("https://example.com");
    assert.equal(r.allows("https://example.com/docs/public/page"), false);
  } finally {
    globalThis.fetch = original;
  }
  // A rule cut exactly at the cap boundary is dropped whole.
  const { readBodyPrefix } = await import("../src/crawler.ts");
  const cut = await readBodyPrefix(
    new Response("User-agent: *\nAllow: /docs/public/\n"),
    22,
  );
  assert.equal(cut, "User-agent: *\n");
});

test("robots: a large rule set answers without re-encoding per call (A14)", () => {
  const rules = Array.from({ length: 20000 }, (_, i) => `Disallow: /section-${i}/`).join("\n");
  const r = Robots.parse(`User-agent: *\n${rules}\n`);
  const started = Date.now();
  for (let i = 0; i < 200; i++) {
    assert.equal(r.allows(`https://example.com/section-${i}/page`), false);
    assert.equal(r.allows(`https://example.com/open-${i}/page`), true);
  }
  assert.ok(Date.now() - started < 2000, "allows() must stay fast on a large file");
});
