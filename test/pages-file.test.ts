import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPagesJsonl } from "../src/pages-file.ts";

test("readPagesJsonl parses stored pages and skips blank and torn lines (V4)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const page = (url: string) =>
    JSON.stringify({ url, source: "test", title: "T", headings: "", text: "body" });
  writeFileSync(
    file,
    [page("https://example.com/a"), "", page("https://example.com/b"), '{"url":"https://exa'].join("\n"),
  );
  const pages = readPagesJsonl(file);
  assert.deepEqual(
    pages.map((p) => p.url),
    ["https://example.com/a", "https://example.com/b"],
  );
});

test("readPagesJsonl skips wrong-shape lines and reports their line numbers (K10)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const good = JSON.stringify({
    url: "https://example.com/a",
    source: "test",
    title: "T",
    headings: "",
    text: "body",
  });
  writeFileSync(
    file,
    [
      good, // line 1: the only valid page
      '{"url":"http://example.com/b","source":"S"}', // line 2: missing fields
      "42", // line 3
      '"just a string"', // line 4
      "null", // line 5
    ].join("\n"),
  );
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  let pages;
  try {
    pages = readPagesJsonl(file);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(
    pages.map((p) => p.url),
    ["https://example.com/a"],
  );
  assert.equal(errors.length, 4);
  for (const n of [2, 3, 4, 5]) {
    assert.ok(
      errors.some((e) => e.includes(`line ${n}:`)),
      `expected a warning naming line ${n}, got: ${errors.join(" | ")}`,
    );
  }
});

test("readPagesJsonl keeps valid sections and drops malformed ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const withSections = JSON.stringify({
    url: "https://example.com/a",
    source: "test",
    title: "T",
    headings: "",
    text: "body",
    sections: [
      { id: "setup", heading: "Setup", offset: 0 },
      { id: 7, heading: "Bad", offset: 3 },
      { id: "later", heading: "Later", offset: "far" },
      null,
    ],
  });
  const legacy = JSON.stringify({
    url: "https://example.com/b",
    source: "test",
    title: "T",
    headings: "",
    text: "body",
  });
  writeFileSync(file, [withSections, legacy].join("\n"));
  const pages = readPagesJsonl(file);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0]?.sections, [{ id: "setup", heading: "Setup", offset: 0 }]);
  assert.equal(pages[1]?.sections, undefined);
});

// Lane A regression tests (A13).
function captureErrors(fn: () => void): string[] {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.error = originalError;
  }
  return errors;
}

test("readPagesJsonl keeps the first page behind a UTF-8 BOM (A13)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const page = JSON.stringify({
    url: "https://example.com/a",
    source: "test",
    title: "T",
    headings: "",
    text: "body",
  });
  writeFileSync(file, "\uFEFF" + page + "\n");
  assert.deepEqual(readPagesJsonl(file).map((p) => p.url), ["https://example.com/a"]);
});

test("readPagesJsonl reports mid-file corruption but not a torn final line (A13)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const page = (url: string) =>
    JSON.stringify({ url, source: "test", title: "T", headings: "", text: "body" });
  writeFileSync(
    file,
    [page("https://example.com/a"), "{corrupt", page("https://example.com/b"), '{"url":"https://exa'].join("\n"),
  );
  let pages: ReturnType<typeof readPagesJsonl> = [];
  const errors = captureErrors(() => {
    pages = readPagesJsonl(file);
  });
  assert.deepEqual(pages.map((p) => p.url), ["https://example.com/a", "https://example.com/b"]);
  assert.equal(errors.length, 1);
  assert.ok(errors[0]?.includes("line 2:"), errors.join(" | "));
});

test("readPagesJsonl rejects empty fields and non-http URLs (A13)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  const base = { source: "test", title: "T", headings: "", text: "body" };
  writeFileSync(
    file,
    [
      JSON.stringify({ ...base, url: "" }),
      JSON.stringify({ ...base, url: "javascript:alert(1)" }),
      JSON.stringify({ ...base, url: "data:text/html,hi" }),
      JSON.stringify({ ...base, url: "https://user:pass@example.com/a" }),
      JSON.stringify({ ...base, url: "https://example.com/a", text: "  " }),
      JSON.stringify({ ...base, url: "https://example.com/good", extra: "dropped" }),
    ].join("\n"),
  );
  let pages: ReturnType<typeof readPagesJsonl> = [];
  const errors = captureErrors(() => {
    pages = readPagesJsonl(file);
  });
  assert.deepEqual(pages.map((p) => p.url), ["https://example.com/good"]);
  assert.equal(errors.length, 5);
  assert.equal((pages[0] as unknown as Record<string, unknown>)?.extra, undefined);
});

test("readPagesJsonl validates section offsets, ids and order (A13)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      url: "https://example.com/a",
      source: "test",
      title: "T",
      headings: "",
      text: "0123456789",
      sections: [
        { id: "late", heading: "Late", offset: 8, extra: true },
        { id: "early", heading: "Early", offset: 2 },
        { id: "early", heading: "Dupe", offset: 3 },
        { id: "past", heading: "Past end", offset: 11 },
        { id: "frac", heading: "Fractional", offset: 1.5 },
        { id: "", heading: "No id", offset: 0 },
      ],
    }),
  );
  const pages = readPagesJsonl(file);
  assert.deepEqual(pages[0]?.sections, [
    { id: "early", heading: "Early", offset: 2 },
    { id: "late", heading: "Late", offset: 8 },
  ]);
});

test("readPagesJsonl refuses an oversized file or line with a clear error (A13)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-pages-test-"));
  const file = join(dir, "pages.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      url: "https://example.com/a",
      source: "test",
      title: "T",
      headings: "",
      text: "body ".repeat(100),
    }),
  );
  assert.throws(() => readPagesJsonl(file, { maxBytes: 100 }), /larger than the 100 byte limit/);
  assert.throws(() => readPagesJsonl(file, { maxLineBytes: 100 }), /line 1 is larger/);
});
