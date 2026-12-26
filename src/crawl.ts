// Crawl CLI: fetches the frozen allowlist of documentation sources and
// appends pages to data/pages.jsonl (one JSON page per line, so an
// interrupted crawl keeps what it already collected).
//
//   node src/crawl.ts <sourceName ...>   crawl the named live sources
//   node src/crawl.ts --live             crawl all live sources
//   node src/crawl.ts --dry-run [names]  list the selected sources, fetch nothing
//   node src/crawl.ts --help             show this usage
//
// A bare run used to crawl every live source by default (R9): live
// crawling now always takes an explicit selection, either source names
// or --live.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crawlSource, validateSource, type Source } from "./crawler.ts";
import { readPagesJsonl } from "./pages-file.ts";

// The frozen corpus (decided 2026-11-16): developer documentation only.
// Frozen so no importer can mutate caps or prefixes for the process.
export const SOURCES: readonly Source[] = Object.freeze([
  Object.freeze({
    name: "MDN",
    seed: "https://developer.mozilla.org/en-US/docs/Web/JavaScript",
    allowedPrefix: "https://developer.mozilla.org/en-US/docs/Web",
    maxPages: 3500,
  }),
  Object.freeze({
    name: "Node.js",
    seed: "https://nodejs.org/api/",
    allowedPrefix: "https://nodejs.org/api/",
    maxPages: 200,
  }),
  Object.freeze({
    name: "TypeScript",
    seed: "https://www.typescriptlang.org/docs/",
    allowedPrefix: "https://www.typescriptlang.org/docs/",
    maxPages: 700,
  }),
  Object.freeze({
    name: "React",
    seed: "https://react.dev/learn",
    allowedPrefix: "https://react.dev/",
    maxPages: 500,
  }),
]);

const OUT = fileURLToPath(new URL("../data/pages.jsonl", import.meta.url));
const LOCK = `${OUT}.lock`;

export interface CliSelection {
  sources: readonly Source[];
  dryRun: boolean;
  help: boolean;
}

// Parse the CLI arguments into a selection. Pure, so the argument rules
// are testable without spawning a crawl. Throws an Error whose message
// is shown to the user (exit 1) for an unknown source name (the V7
// check), an unknown flag, --live combined with names, or no selection
// at all (R9: a bare run must not default to the live corpus). Flags
// and names are validated before help is honoured, so --help with a
// bad name or flag is an error, not a silent success. A bare -- ends
// flag parsing; everything after it is a source name.
export function parseArgs(argv: string[]): CliSelection {
  const names: string[] = [];
  let live = false;
  let dryRun = false;
  let help = false;
  let flagsDone = false;
  for (const arg of argv) {
    if (!flagsDone && arg === "--") flagsDone = true;
    else if (!flagsDone && arg === "--live") live = true;
    else if (!flagsDone && arg === "--dry-run") dryRun = true;
    else if (!flagsDone && (arg === "--help" || arg === "-h")) help = true;
    else if (!flagsDone && arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`);
    else if (!names.includes(arg)) names.push(arg);
  }
  const unknown = names.filter((name) => !SOURCES.some((s) => s.name === name));
  if (unknown.length) {
    const hints = unknown
      .map((name) => {
        const match = SOURCES.find((s) => s.name.toLowerCase() === name.toLowerCase());
        return match ? ` Did you mean ${match.name}?` : "";
      })
      .join("");
    throw new Error(
      `unknown source name(s): ${unknown.join(", ")}.${hints} Known sources: ${SOURCES.map((s) => s.name).join(", ")}`,
    );
  }
  if (live && names.length) {
    throw new Error("--live selects all sources; do not combine it with source names");
  }
  if (help) return { sources: [], dryRun, help };
  if (!live && !names.length && !dryRun) {
    throw new Error(
      "no sources selected: name the sources to crawl, or pass --live for all of them (see --help)",
    );
  }
  const sources = live || !names.length
    ? SOURCES
    : SOURCES.filter((s) => names.includes(s.name));
  return { sources, dryRun, help };
}

export function usage(): string {
  return [
    "Usage:",
    "  node src/crawl.ts <sourceName ...>   crawl the named live sources",
    "  node src/crawl.ts --live             crawl all live sources",
    "  node src/crawl.ts --dry-run [names]  list the selected sources, fetch nothing",
    "  node src/crawl.ts --help             show this usage",
    "",
    `Known sources: ${SOURCES.map((s) => s.name).join(", ")}`,
    "Live crawling always takes an explicit selection: a bare run fetches nothing.",
  ].join("\n");
}

async function main(): Promise<void> {
  let selection: CliSelection;
  try {
    selection = parseArgs(process.argv.slice(2));
    // Validate the whole selection up front, dry run included, so a
    // bad seed or prefix fails before anything is fetched or written.
    if (!selection.help) {
      for (const source of selection.sources) validateSource(source);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  if (selection.help) {
    console.log(usage());
    return;
  }
  if (selection.dryRun) {
    console.log("dry run: no pages will be fetched");
    for (const s of selection.sources) {
      console.log(`  ${s.name}: seed ${s.seed} (cap ${s.maxPages})`);
    }
    return;
  }
  const sources = selection.sources;

  mkdirSync(fileURLToPath(new URL("../data", import.meta.url)), { recursive: true });
  // One crawl at a time appends to pages.jsonl: two concurrent runs
  // interleaved and duplicated lines. The lock is exclusive-create;
  // a stale lock from a killed run is named so it can be removed.
  let lockFd: number;
  try {
    lockFd = openSync(LOCK, "wx");
  } catch {
    console.error(
      `another crawl appears to be running (lock file ${LOCK}). ` +
        `If no crawl is running, delete that file and try again.`,
    );
    process.exit(1);
  }
  writeSync(lockFd, `${process.pid}\n`);
  let exitCode = 0;
  let outFd: number | null = null;
  try {
    const alreadyHave = new Set<string>();
    if (existsSync(OUT)) {
      try {
        for (const page of readPagesJsonl(OUT)) alreadyHave.add(page.url);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
      }
      console.log(`resume: ${alreadyHave.size} pages already stored`);
    }
    outFd = openSync(OUT, "a");
    const fd = outFd;
    const started = Date.now();
    let stored = 0;
    for (const source of sources) {
      console.log(`\n== ${source.name} (cap ${source.maxPages}) ==`);
      let lastLoggedFetched = 0;
      try {
        const n = await crawlSource(source, {
          alreadyHave,
          onPage: (page) => {
            writeSync(fd, JSON.stringify(page) + "\n");
            fsyncSync(fd);
            alreadyHave.add(page.url);
            stored++;
          },
          onProgress: (name, fetched, queued, attempts) => {
            // Log on change, not on every traversal that happens to
            // sit on a multiple of 50.
            if (fetched > 0 && fetched % 50 === 0 && fetched !== lastLoggedFetched) {
              lastLoggedFetched = fetched;
              console.log(
                `  ${name}: ${fetched} fetched, ${queued} queued, ${attempts} requests`,
              );
            }
          },
        });
        console.log(`== ${source.name}: ${n} new pages fetched ==`);
      } catch (e) {
        // One source failing (for example a full disk on append) is
        // reported and the remaining sources still run; the process
        // exits nonzero once in-flight work has settled.
        exitCode = 1;
        console.error(
          `== ${source.name} failed: ${e instanceof Error ? e.message : String(e)} ==`,
        );
      }
    }
    console.log(
      `\ndone: ${stored} new pages stored in ${((Date.now() - started) / 60000).toFixed(1)} min -> ${OUT}`,
    );
  } catch (e) {
    exitCode = 1;
    console.error(e instanceof Error ? e.message : String(e));
  } finally {
    if (outFd !== null) closeSync(outFd);
    closeSync(lockFd);
    try {
      unlinkSync(LOCK);
    } catch {
      // Already gone.
    }
  }
  if (exitCode !== 0) process.exit(exitCode);
}

// Run only as the CLI entry point, so tests can import parseArgs and
// SOURCES without starting a crawl.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
