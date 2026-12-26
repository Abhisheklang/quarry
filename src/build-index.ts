// Build-index CLI: reads data/pages.jsonl and writes data/index.json.
//
//   node src/build-index.ts
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildIndex, stats } from "./engine.ts";
import { readPagesJsonl } from "./pages-file.ts";
import type { CrawledPage } from "./crawler.ts";

const IN = fileURLToPath(new URL("../data/pages.jsonl", import.meta.url));
const OUT = fileURLToPath(new URL("../data/index.json", import.meta.url));

export function buildIndexFile(input: string, output: string): number {
  let rawPages: CrawledPage[];
  try {
    rawPages = readPagesJsonl(input);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      console.error(
        `No crawled pages at ${input}. Run the crawl first:\n` +
          `  node src/crawl.ts Node.js`,
      );
    } else {
      console.error(
        `Could not read crawled pages at ${input}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return 1;
  }
  // A recrawled page appended after an older copy of the same URL is
  // the fresher text, so the last copy wins, not the first.
  const byUrl = new Map<string, CrawledPage>();
  for (const page of rawPages) {
    byUrl.delete(page.url);
    byUrl.set(page.url, page);
  }
  const pages = [...byUrl.values()];
  if (pages.length === 0) {
    console.error(
      `No usable pages in ${input}, so no index was written. ` +
        `Run the crawl first, then build the index again.`,
    );
    return 1;
  }
  const started = Date.now();
  try {
    const index = buildIndex(pages);
    mkdirSync(dirname(output), { recursive: true });
    // Write beside the target, fsync, then rename over it: a crash or
    // a full disk mid-write leaves the previous good index in place
    // instead of truncating it into a corrupt file.
    const tmp = `${output}.tmp-${process.pid}`;
    try {
      const fd = openSync(tmp, "w");
      try {
        writeFileSync(fd, JSON.stringify(index));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, output);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // The temp file may never have been created.
      }
      throw e;
    }
    const s = stats(index);
    console.log(
      `indexed ${s.documents} docs | ${s.terms} terms | avg length ${s.avgDocLength} tokens | ` +
        `sources ${JSON.stringify(s.sources)} | built in ${Date.now() - started}ms -> ${output}`,
    );
    return 0;
  } catch (e) {
    console.error(
      `Could not build the index at ${output}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }
}

export function buildIndexUsage(): string {
  return [
    "Usage:",
    "  node src/build-index.ts   build data/index.json from data/pages.jsonl",
    "",
    "It takes no arguments.",
  ].join("\n");
}

// Unknown arguments are rejected instead of ignored: --help used to
// build and overwrite the index anyway.
export function runBuildIndexCli(argv: string[]): number {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(buildIndexUsage());
    return 0;
  }
  if (argv.length > 0) {
    console.error(`unknown argument(s): ${argv.join(", ")}\n${buildIndexUsage()}`);
    return 1;
  }
  return buildIndexFile(IN, OUT);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runBuildIndexCli(process.argv.slice(2));
}
