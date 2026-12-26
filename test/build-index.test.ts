import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildIndexFile, runBuildIndexCli } from "../src/build-index.ts";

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

// Lane A regression tests (A12).
test("build-index keeps the last copy of a duplicated URL (A12)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-build-"));
  const input = join(dir, "pages.jsonl");
  const output = join(dir, "index.json");
  const page = (text: string) =>
    JSON.stringify({
      url: "https://example.com/docs/page",
      source: "test",
      title: "Page",
      headings: "",
      text,
    });
  writeFileSync(input, page("stalealpha wording from the first crawl") + "\n" + page("freshbeta wording from the recrawl") + "\n");
  assert.equal(buildIndexFile(input, output), 0);
  const index = readFileSync(output, "utf-8");
  assert.ok(index.includes("freshbeta"), "the recrawled copy must win");
  assert.ok(!index.includes("stalealpha"), "the stale copy must not survive");
  // The atomic write leaves no temp file behind.
  assert.deepEqual(readdirSync(dir).sort(), ["index.json", "pages.jsonl"]);
});

test("build-index leaves the previous index in place on failure (A12)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarry-build-"));
  const input = join(dir, "pages.jsonl");
  const output = join(dir, "index.json");
  writeFileSync(output, "previous good index");
  writeFileSync(input, "\n");
  assert.equal(buildIndexFile(input, output), 1);
  assert.equal(readFileSync(output, "utf-8"), "previous good index");
  // An unreadable input (a directory) is a clean error, not a stack.
  assert.equal(buildIndexFile(dir, output), 1);
  assert.equal(readFileSync(output, "utf-8"), "previous good index");
});

test("build-index rejects unknown arguments instead of building (A12)", () => {
  assert.equal(runBuildIndexCli(["--bogus"]), 1);
  assert.equal(runBuildIndexCli(["--help"]), 0);
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const bogus = spawnSync(process.execPath, ["src/build-index.ts", "--bogus"], {
    cwd,
    encoding: "utf-8",
    timeout: 30000,
  });
  assert.equal(bogus.status, 1);
  assert.ok(bogus.stderr.includes("unknown argument"), bogus.stderr);
  const help = spawnSync(process.execPath, ["src/build-index.ts", "--help"], {
    cwd,
    encoding: "utf-8",
    timeout: 30000,
  });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("Usage"), help.stdout);
});
