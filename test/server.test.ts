import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tempDirs: string[] = [];

function writeIndex(value: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "quarry-server-test-"));
  tempDirs.push(dir);
  const path = join(dir, "index.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Self-contained minimal index: data/index.json is gitignored, so CI has
// no index on disk. The server only needs a structurally valid one.
const INDEX = writeIndex({
  version: 1,
  builtAt: new Date().toISOString(),
  docs: [
    {
      url: "https://example.com/docs/promise",
      source: "test",
      title: "Promises",
      text: "A promise represents an asynchronous operation.",
      len: 6,
      sections: [{ id: "intro", heading: "Intro", offset: 0 }],
    },
  ],
  postings: { promis: [[0, [0]]] }, // queries stem "promise" to "promis"
  avgLen: 6,
  sources: { test: 1 },
});

interface RunningServer {
  child: ChildProcess;
  base: string;
  port: number;
  close: () => Promise<void>;
}

// Ephemeral ports (PORT=0) with the bound port read from the startup
// banner: fixed ports collide with anything else on the machine, and
// stderr is kept so a startup failure says why.
async function startServer(indexPath: string = INDEX): Promise<RunningServer> {
  const child = spawn(process.execPath, ["src/server.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", QUARRY_INDEX: indexPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr += chunk));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`server did not start. stdout: ${stdout} stderr: ${stderr}`)),
      10000,
    );
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${code}. stdout: ${stdout} stderr: ${stderr}`));
    });
  });
  const close = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    child.kill("SIGTERM");
    await Promise.race([
      exited,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000),
      ),
    ]);
    await exited;
  };
  return { child, base: `http://127.0.0.1:${port}`, port, close };
}

async function withServer(
  t: { after: (fn: () => Promise<void>) => void },
  indexPath?: string,
): Promise<RunningServer> {
  const server = await startServer(indexPath);
  t.after(server.close);
  return server;
}

function assertSecurityHeaders(res: Response) {
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("default-src 'none'"), `CSP missing default-src: ${csp}`);
  assert.ok(csp.includes("script-src 'self'"), `CSP missing script-src: ${csp}`);
  assert.ok(csp.includes("object-src 'none'"), `CSP missing object-src: ${csp}`);
  assert.ok(csp.includes("frame-ancestors 'none'"), `CSP missing frame-ancestors: ${csp}`);
  assert.ok(!csp.includes("unsafe-inline"), `CSP must not allow inline code: ${csp}`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.ok(res.headers.get("permissions-policy")?.includes("camera=()"));
  assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
}

function rawRequest(port: number, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(bytes));
    let data = "";
    sock.on("data", (chunk) => (data += chunk));
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
    setTimeout(() => reject(new Error("no response to the raw request")), 5000);
  });
}

test("security headers and no-store on every dynamic route, 404 and 405", async (t) => {
  const { base } = await withServer(t);
  for (const path of ["/", "/search?q=promise", "/dashboard", "/api", "/api/search?q=promise", "/api/stats", "/health", "/no-such-page"]) {
    const res = await fetch(`${base}${path}`);
    assertSecurityHeaders(res);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path} must be no-store`);
    await res.text();
  }
  const method = await fetch(`${base}/`, { method: "OPTIONS" });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET, HEAD");
  assertSecurityHeaders(method);
  await method.text();
  const bad = await fetch(`${base}/api/search`);
  assert.equal(bad.status, 400);
  assertSecurityHeaders(bad);
  await bad.text();
});

test("pages load same-origin CSS and JS with no inline style or script", async (t) => {
  const { base } = await withServer(t);
  for (const path of ["/", "/search?q=promise", "/dashboard", "/api", "/no-such-page"]) {
    const html = await (await fetch(`${base}${path}`)).text();
    assert.ok(html.includes('<link rel="stylesheet" href="/assets/app.css">'), path);
    assert.ok(html.includes('<script src="/assets/app.js" defer></script>'), path);
    assert.ok(!html.includes("<style"), `${path} must not inline CSS`);
    assert.ok(!html.includes(" style="), `${path} must not use inline styles`);
    assert.ok(!/<script>/.test(html), `${path} must not inline JS`);
    assert.ok(html.includes('name="color-scheme" content="light dark"'), path);
    assert.ok(html.includes("<main"), `${path} needs a main landmark`);
    assert.ok(html.includes("<h1"), `${path} needs an h1`);
    assert.ok(html.includes("<footer>"), `${path} needs the shared footer`);
    assert.ok(html.includes("https://github.com/Abhisheklang/quarry"), `${path} footer links the repo`);
    assert.ok(html.includes('<a href="/api">API</a>'), `${path} footer links the API docs`);
  }
  const css = await fetch(`${base}/assets/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  assert.ok(css.headers.get("etag"));
  const cssText = await css.text();
  // Phone topbar wraps to two rows, targets are 44px, contrast pairs are
  // the AA-checked variables, and the native search clear button is off.
  assert.ok(cssText.includes('grid-template-areas:"brand dash" "search search"'));
  assert.ok(cssText.includes("min-height:44px"));
  assert.ok(cssText.includes("--btn:#b45309"));
  assert.ok(cssText.includes("--btn:#f59e0b"));
  assert.ok(cssText.includes("--mark-ink:#1c1917"));
  assert.ok(cssText.includes("::placeholder"));
  assert.ok(cssText.includes(":focus-visible"));
  assert.ok(cssText.includes("100dvh"));
  assert.ok(cssText.includes("overflow-wrap:anywhere"));
  assert.ok(cssText.includes("::-webkit-search-cancel-button"));
  assert.ok(cssText.includes("@media (prefers-color-scheme:dark)"));
  const js = await (await fetch(`${base}/assets/app.js`)).text();
  assert.ok(js.includes("pageshow"), "searching state resets on pageshow");
  assert.ok(js.includes("aria-busy"));
  assert.ok(js.includes("submit.disabled = true"));
  assert.ok(js.includes("e.isComposing"), "the / shortcut ignores IME composition");
  assert.ok(js.includes("e.repeat"));
  assert.ok(js.includes("SELECT|BUTTON|A"), "the / shortcut ignores interactive elements");
  // The client script ships as a string in server.ts, outside tsc: at
  // least prove it parses as JavaScript.
  assert.doesNotThrow(() => new Function(js));
  // WCAG AA contrast, computed from the served variables in both schemes.
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
  };
  const vars = (block: string) =>
    Object.fromEntries([...block.matchAll(/(--[a-z-]+):(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
  const light = vars(cssText.split("@media (prefers-color-scheme:dark)")[0] ?? "");
  const dark = vars(cssText.split("@media (prefers-color-scheme:dark)")[1] ?? "");
  for (const [name, scheme] of [["light", light], ["dark", dark]] as const) {
    for (const [fg, bg] of [
      ["--btn-ink", "--btn"],
      ["--btn-ink", "--btn-hover"],
      ["--mark-ink", "--mark"],
      ["--muted", "--paper"],
      ["--muted", "--card"],
      ["--accent", "--accent-soft"],
      ["--accent", "--paper"],
      ["--link", "--paper"],
      ["--body", "--paper"],
      ["--ink", "--paper"],
      ["--on-badge", "--slate-badge"],
    ] as const) {
      const ratio = contrast(scheme[fg] ?? "#000000", scheme[bg] ?? "#ffffff");
      assert.ok(ratio >= 4.5, `${name} ${fg} on ${bg} is ${ratio.toFixed(2)}:1, below AA`);
    }
  }
});

test("assets serve exact bytes with ETag revalidation and sandbox CSP", async (t) => {
  const { base } = await withServer(t);
  const res = await fetch(`${base}/assets/logo.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.match(res.headers.get("cache-control") ?? "", /max-age=86400/);
  const served = Buffer.from(await res.arrayBuffer());
  const onDisk = readFileSync(fileURLToPath(new URL("../assets/logo.png", import.meta.url)));
  assert.ok(served.equals(onDisk), "served logo must equal the file on disk");
  const etag = res.headers.get("etag") ?? "";
  const revalidated = await fetch(`${base}/assets/logo.png`, {
    headers: { "if-none-match": etag },
  });
  assert.equal(revalidated.status, 304);
  assert.equal(await revalidated.text(), "");
  for (const [path, type] of [
    ["/assets/favicon.png", "image/png"],
    ["/assets/logo.svg", "image/svg+xml"],
  ] as const) {
    const asset = await fetch(`${base}${path}`);
    assert.equal(asset.status, 200, path);
    assert.equal(asset.headers.get("content-type"), type);
    await asset.arrayBuffer();
  }
  for (const path of ["/assets/missing.png", "/assets/../src/server.ts", "/src/server.ts"]) {
    const missing = await fetch(`${base}${path}`);
    assert.equal(missing.status, 404, path);
    await missing.text();
  }
  const head = await fetch(`${base}/assets/logo.png`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get("content-length")) > 0);
  assert.equal(await head.text(), "");
});

test("gzip is applied to compressible responses when accepted", async (t) => {
  const { port } = await withServer(t);
  const headers = await new Promise<Record<string, string | string[] | undefined>>(
    (resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path: "/assets/app.css", headers: { "accept-encoding": "gzip" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.headers));
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
  assert.equal(headers["content-encoding"], "gzip");
});

test("/api/search echoes effective parameters and honours offset", async (t) => {
  const { base } = await withServer(t);
  const first = await fetch(`${base}/api/search?q=promise&limit=1&offset=0&source=test`);
  assert.match(first.headers.get("content-type") ?? "", /application\/json/);
  const firstBody = JSON.parse(await first.text());
  assert.equal(firstBody.query, "promise");
  assert.equal(firstBody.source, "test");
  assert.equal(firstBody.limit, 1);
  assert.equal(firstBody.offset, 0);
  assert.equal(firstBody.nextOffset, null);
  assert.equal(firstBody.total, 1);
  assert.equal(firstBody.results.length, 1);
  assert.ok(firstBody.results[0].url.endsWith("#intro"), "section fragment is in the result URL");
  const past = JSON.parse(
    await (await fetch(`${base}/api/search?q=promise&limit=1&offset=1`)).text(),
  );
  assert.equal(past.total, 1);
  assert.equal(past.results.length, 0);
  assert.equal(past.source, null);
});

test("/api/search rejects invalid parameters with a JSON 400", async (t) => {
  const { base } = await withServer(t);
  const badPaths = [
    "/api/search",
    "/api/search?q=",
    "/api/search?q=%20%20",
    `/api/search?q=${"a".repeat(257)}`,
    "/api/search?q=promise&limit=abc",
    "/api/search?q=promise&limit=0",
    "/api/search?q=promise&limit=51",
    "/api/search?q=promise&limit=2.5",
    "/api/search?q=promise&limit=-1",
    "/api/search?q=promise&offset=-1",
    "/api/search?q=promise&offset=1.5",
    "/api/search?q=promise&offset=100001",
    "/api/search?q=promise&source=Nope",
    "/api/search?q=promise&q=again",
  ];
  for (const path of badPaths) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 400, path);
    const body = JSON.parse(await res.text());
    assert.equal(typeof body.error, "string", path);
    assert.ok(body.error.length > 0, path);
  }
});

test("HTML search validates parameters and canonicalises past-end pages", async (t) => {
  const { base } = await withServer(t);
  for (const path of [
    "/search?q=promise&page=abc",
    "/search?q=promise&page=0",
    "/search?q=promise&page=-1",
    "/search?q=promise&page=1.5",
    `/search?q=${"a".repeat(257)}`,
    "/search?q=promise&q=again",
  ]) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 400, path);
    await res.text();
  }
  const past = await fetch(`${base}/search?q=promise&page=999`, { redirect: "manual" });
  assert.equal(past.status, 302);
  assert.equal(past.headers.get("location"), "/search?q=promise");
  await past.text();
  const slash = await fetch(`${base}/search/?q=promise`, { redirect: "manual" });
  assert.equal(slash.status, 301);
  assert.equal(slash.headers.get("location"), "/search?q=promise");
  await slash.text();
  const encoded = await fetch(`${base}/%73earch?q=promise`, { redirect: "manual" });
  assert.equal(encoded.status, 301);
  assert.equal(encoded.headers.get("location"), "/search?q=promise");
  await encoded.text();
  const malformed = await fetch(`${base}/%E0%A4%A`);
  assert.equal(malformed.status, 400);
  await malformed.text();
});

test("unknown source, empty query and stopword query get honest states", async (t) => {
  const { base } = await withServer(t);
  const unknown = await (await fetch(`${base}/search?q=promise&source=Foo`)).text();
  assert.ok(unknown.includes("is not a source in this index"));
  assert.ok(unknown.includes("in all sources"));
  assert.ok(unknown.includes(">Dismiss</a>"), "the notice can be dismissed");
  const empty = await (await fetch(`${base}/search?q=`)).text();
  assert.ok(empty.includes("Type a word or two to search"));
  assert.ok(!empty.includes('No results for ""'));
  const preset = await (await fetch(`${base}/search?source=test`)).text();
  assert.ok(preset.includes("Searching test only"));
  assert.ok(preset.includes('aria-current="true"'), "active source chip is announced");
  const stopwords = await (await fetch(`${base}/search?q=the+of+and`)).text();
  assert.ok(stopwords.includes("No searchable words in that query"));
  const nonLatin = await (
    await fetch(`${base}/search?q=${encodeURIComponent("承诺")}`)
  ).text();
  assert.ok(!nonLatin.includes("No searchable words in that query"));
  assert.ok(nonLatin.includes("No results"));
  const one = await (await fetch(`${base}/search?q=promise`)).text();
  assert.ok(one.includes("1 result ("), "singular result grammar");
  assert.ok(!one.includes("About 1"), "exact totals are not hedged");
  assert.ok(one.includes("Promises - Intro"), "section heading joins the link text");
  assert.ok(one.includes("#intro"), "the link carries the section fragment");
});

test("home, dashboard and API docs controls all do something", async (t) => {
  const { base } = await withServer(t);
  const home = await (await fetch(`${base}/`)).text();
  assert.ok(!home.includes("required"), "no native validation popup");
  assert.ok(home.includes("novalidate"));
  assert.ok(home.includes('role="status"'), "hint live region is always present");
  assert.ok(!home.includes('role="status" hidden'), "hint is not inserted hidden");
  assert.ok(home.includes('class="pill" href="/search?source=test"'), "source pills link to filtered search");
  assert.ok(home.includes("<kbd>/</kbd>"), "the / shortcut is discoverable");
  assert.ok(home.includes('aria-label="Clear search"'), "custom clear button");
  assert.ok(home.includes('autocomplete="off"'));
  assert.ok(home.includes('enterkeyhint="search"'));
  const dash = await (await fetch(`${base}/dashboard`)).text();
  assert.ok(dash.includes('action="/search"'), "dashboard has a search box");
  assert.ok(dash.includes('href="/search?source=test"'), "dashboard sources link to search");
  assert.ok(dash.includes('class="term" href="/search?q=promis"'), "dashboard terms link to search");
  assert.ok(dash.includes("needs a restart"), "restart-to-reload is stated");
  assert.ok(dash.includes("data-local-time"), "build time localises in the browser");
  assert.ok(!dash.includes("0 MB"), "small indexes do not round to 0 MB");
  assert.ok(dash.includes('aria-label="Quarry home"'));
  const api = await (await fetch(`${base}/api`)).text();
  assert.ok(api.includes("/api/search"));
  assert.ok(api.includes("no CORS"));
  assert.ok(api.includes("Retry-After"));
  const stats = JSON.parse(await (await fetch(`${base}/api/stats`)).text());
  assert.equal(typeof stats.indexSizeMb, "number");
  assert.equal(typeof stats.indexSizeBytes, "number");
  assert.ok(stats.indexSizeBytes > 0);
});

test("pager announces the current page and past-end redirects to it", async (t) => {
  const docs = Array.from({ length: 11 }, (_, i) => ({
    url: `https://example.com/docs/page-${i}`,
    source: "test",
    title: `Promise page ${i}`,
    text: "A promise represents an asynchronous operation.",
    len: 6,
  }));
  const paged = writeIndex({
    version: 1,
    builtAt: new Date().toISOString(),
    docs,
    postings: { promis: docs.map((_, i) => [i, [0]]) },
    avgLen: 6,
    sources: { test: 11 },
  });
  const { base } = await withServer(t, paged);
  const first = await (await fetch(`${base}/search?q=promise`)).text();
  assert.ok(first.includes('aria-current="page">Page 1 of 2</span>'));
  assert.ok(first.includes("11 results"));
  const second = await (await fetch(`${base}/search?q=promise&page=2`)).text();
  assert.ok(second.includes('aria-current="page">Page 2 of 2</span>'));
  const past = await fetch(`${base}/search?q=promise&page=3`, { redirect: "manual" });
  assert.equal(past.status, 302);
  assert.equal(past.headers.get("location"), "/search?q=promise&page=2");
  await past.text();
});

test("crafted index data cannot inject markup or unsafe links", async (t) => {
  const evil = '"><img src=x onerror=alert(1)>';
  const crafted = writeIndex({
    version: 1,
    builtAt: "not a date",
    docs: [
      {
        url: "javascript:alert(1)",
        source: evil,
        title: "<script>alert(2)</script>",
        text: "promise **<img src=y onerror=alert(3)>** text",
        len: 6,
      },
      {
        url: "https://user:secret@example.com:8443/docs/promise?x=1#frag",
        source: evil,
        title: "Credentialed",
        text: "promise text",
        len: 6,
      },
    ],
    postings: { promis: [[0, [0]], [1, [0]]] },
    avgLen: 6,
    sources: { [evil]: 2 },
  });
  const { base } = await withServer(t, crafted);
  const html = await (await fetch(`${base}/search?q=promise`)).text();
  assert.ok(!html.includes("<img src=x onerror=alert(1)>"), "source payload must be escaped");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!html.includes("<script>alert(2)</script>"), "title payload must be escaped");
  assert.ok(!html.includes('href="javascript:'), "javascript: URL must not become a link");
  assert.ok(!html.includes("user:secret"), "credentialed URL must not become a link");
  assert.ok(!html.includes("<img src=y"), "snippet markup must stay escaped inside marks");
  const dash = await (await fetch(`${base}/dashboard`)).text();
  assert.ok(dash.includes("build date is unavailable"), "invalid build date is stated, not omitted");
});

test("loopback bind rejects foreign Host headers (DNS rebinding guard)", async (t) => {
  const { base, port } = await withServer(t);
  const evil = await rawRequest(
    port,
    `GET /dashboard HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`,
  );
  assert.ok(evil.startsWith("HTTP/1.1 403"), evil.slice(0, 80));
  const wrongPort = await rawRequest(
    port,
    `GET /health HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: close\r\n\r\n`,
  );
  assert.ok(wrongPort.startsWith("HTTP/1.1 403"), wrongPort.slice(0, 80));
  const local = await fetch(`http://localhost:${port}/health`);
  assert.equal(local.status, 200);
  await local.text();
  const ok = await fetch(`${base}/health`);
  assert.equal(ok.status, 200);
  await ok.text();
});

test("rate limit covers HTML search and returns Retry-After; assets and health are exempt", async (t) => {
  const { base } = await withServer(t);
  const statuses: number[] = [];
  let retryAfter: string | null = null;
  let rateLimit: string | null = null;
  for (let i = 0; i < 65; i++) {
    const res = await fetch(`${base}/search?q=promise`);
    statuses.push(res.status);
    if (res.status === 429) {
      retryAfter = res.headers.get("retry-after");
      rateLimit = res.headers.get("ratelimit-limit");
      assertSecurityHeaders(res);
    }
    await res.text();
  }
  assert.equal(statuses.filter((s) => s === 200).length, 60);
  assert.equal(statuses.filter((s) => s === 429).length, 5);
  assert.ok(Number(retryAfter) >= 1, "429 carries Retry-After");
  assert.equal(rateLimit, "60");
  const asset = await fetch(`${base}/assets/logo.png`);
  assert.equal(asset.status, 200, "assets stay available past the limit");
  await asset.arrayBuffer();
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200, "health stays available past the limit");
  await health.text();
});

test("non-GET methods are rejected and HEAD returns headers only", async (t) => {
  const { base } = await withServer(t);
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const res = await fetch(`${base}/`, { method });
    assert.equal(res.status, 405, `${method} / should be 405`);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
    await res.text();
  }
  const head = await fetch(`${base}/`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get("content-length")) > 0);
  assert.equal(await head.text(), "");
});

test("invalid PORT values exit with a clear message", () => {
  for (const port of ["abc", "", "0x10", " 3000", "3000 ", "-1", "65536", "1.5"]) {
    const result = spawnSync(process.execPath, ["src/server.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: port, QUARRY_INDEX: INDEX },
      encoding: "utf-8",
      timeout: 10000,
    });
    assert.equal(result.status, 1, `PORT=${JSON.stringify(port)}`);
    assert.ok(result.stderr.includes("Invalid PORT"), result.stderr);
    assert.ok(!result.stderr.includes("NaN"), result.stderr);
  }
});

test("malformed index shapes exit with the rebuild message", () => {
  const base = {
    version: 1,
    builtAt: new Date().toISOString(),
    docs: [
      {
        url: "https://example.com/docs/promise",
        source: "test",
        title: "Promises",
        text: "A promise.",
        len: 6,
      },
    ],
    postings: { promis: [[0, [0]]] },
    avgLen: 6,
    sources: { test: 1 },
  };
  const variants: unknown[] = [
    { ...base, docs: [null] },
    { ...base, docs: [{ ...base.docs[0], len: "6" }] },
    { ...base, postings: { promis: "nope" } },
    { ...base, postings: { promis: [[9, [0]]] } },
    { ...base, postings: { promis: [[0, ["0"]]] } },
    { ...base, sources: { test: "1" } },
    { ...base, avgLen: -1 },
    { ...base, avgLen: null },
    { ...base, version: 3 },
    // Version 2 with version 1 entry shapes is malformed, not misread.
    { ...base, version: 2 },
    { ...base, version: 2, postings: { promis: [[0, "x", 0, 1, [0]]] } },
  ];
  for (const variant of variants) {
    const result = spawnSync(process.execPath, ["src/server.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: "0", QUARRY_INDEX: writeIndex(variant) },
      encoding: "utf-8",
      timeout: 10000,
    });
    assert.equal(result.status, 1, JSON.stringify(variant));
    assert.ok(result.stderr.includes("Could not read the index"), result.stderr);
    assert.ok(result.stderr.includes("build-index"), result.stderr);
  }
});

test("a version 2 index built by the current engine serves search", async (t) => {
  const indexPath = writeIndex({
    version: 2,
    builtAt: new Date().toISOString(),
    docs: [
      {
        url: "https://example.com/docs/promise",
        source: "test",
        title: "Promises",
        text: "A promise represents an asynchronous operation.",
        len: 6,
        titleLen: 1,
        headingLen: 0,
      },
    ],
    postings: { promis: [[0, 1, 0, 1, [1]]] },
    avgLen: 6,
    avgTitleLen: 1,
    avgHeadingLen: 0,
    sources: { test: 1 },
  });
  const server = await startServer(indexPath);
  t.after(() => server.close());
  const res = await fetch(`${server.base}/api/search?q=promise`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { total: number };
  assert.equal(body.total, 1);
});

test("a malformed request-target gets a 400 and the server stays up (Q-ADV-1)", async (t) => {
  const { base, port } = await withServer(t);
  const raw = await rawRequest(
    port,
    `GET /\\ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
  );
  assert.ok(raw.startsWith("HTTP/1.1 400"), `expected a 400 response, got: ${raw.slice(0, 80)}`);
  const after = await fetch(`${base}/health`);
  assert.equal(after.status, 200);
  await after.text();
});

test("SIGTERM shuts the server down cleanly", { skip: process.platform === "win32" }, async () => {
  const server = await startServer();
  const exited = new Promise<number | null>((resolve) =>
    server.child.on("exit", (code) => resolve(code)),
  );
  server.child.kill("SIGTERM");
  const code = await Promise.race([
    exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
  ]);
  assert.equal(code, 0);
});
