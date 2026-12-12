import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndexFile } from "../src/build-index.ts";

test("build-index refuses a missing pages file with a clear message", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry build "));
  assert.equal(buildIndexFile(join(dir, "pages.jsonl"), join(dir, "index.json")), 1);
  assert.equal(existsSync(join(dir, "index.json")), false);
});

test("build-index refuses zero usable pages instead of writing an empty index", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-build-"));
  const input = join(dir, "pages.jsonl");
  writeFileSync(input, "\n");
  assert.equal(buildIndexFile(input, join(dir, "index.json")), 1);
  assert.equal(existsSync(join(dir, "index.json")), false);
});

test("build-index writes an index for usable pages", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-build-"));
  const input = join(dir, "pages.jsonl");
  writeFileSync(
    input,
    JSON.stringify({
      url: "https://example.com/docs/promise",
      source: "test",
      title: "Promises",
      headings: "Promise",
      text: "A promise represents an asynchronous operation.",
    }) + "\n",
  );
  assert.equal(buildIndexFile(input, join(dir, "index.json")), 0);
  assert.equal(existsSync(join(dir, "index.json")), true);
});
