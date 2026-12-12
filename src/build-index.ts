// Build-index CLI: reads data/pages.jsonl and writes data/index.json.
//
//   node src/build-index.ts
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildIndex, stats } from "./engine.ts";
import { readPagesJsonl } from "./pages-file.ts";
import type { CrawledPage } from "./crawler.ts";

const IN = fileURLToPath(new URL("../data/pages.jsonl", import.meta.url));
const OUT = fileURLToPath(new URL("../data/index.json", import.meta.url));

export function buildIndexFile(input: string, output: string): number {
  if (!existsSync(input)) {
    console.error(
      `No crawled pages at ${input}. Run the crawl first:\n` +
        `  node src/crawl.ts Node.js`,
    );
    return 1;
  }
  const seen = new Set<string>();
  const pages: CrawledPage[] = [];
  for (const page of readPagesJsonl(input)) {
    if (seen.has(page.url)) continue;
    seen.add(page.url);
    pages.push(page);
  }
  if (pages.length === 0) {
    console.error(
      `No usable pages in ${input}, so no index was written. ` +
        `Run the crawl first, then build the index again.`,
    );
    return 1;
  }
  const started = Date.now();
  const index = buildIndex(pages);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(index));
  const s = stats(index);
  console.log(
    `indexed ${s.documents} docs | ${s.terms} terms | avg length ${s.avgDocLength} tokens | ` +
      `sources ${JSON.stringify(s.sources)} | built in ${Date.now() - started}ms -> ${output}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = buildIndexFile(IN, OUT);
}
