// Fails if any tracked file, or the built site in .next, contains a term from a git-ignored list.
// The list itself never goes into a tracked file, so this script holds no terms of its own.
//
// Usage: npx tsx scripts/check-banned-terms.ts [--list <file>] [--build]
//   Reads every internal/*-terms.txt unless --list names one file.
//   --build also scans the built site's static and server folders (run after `next build`;
//   NEXT_DIST_DIR names the build folder when it is not .next).
// List format: one term per line, "#" starts a comment, "i:" makes a term case-insensitive.
// Exit codes: 0 clean (or no list on this machine), 1 a term was found.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const INTERNAL = join(ROOT, "internal");
const lists = argv.includes("--list")
  ? [resolve(ROOT, argv[argv.indexOf("--list") + 1]!)]
  : existsSync(INTERNAL)
    ? readdirSync(INTERNAL).filter((f) => f.endsWith("-terms.txt")).map((f) => join(INTERNAL, f))
    : [];
const MAX_BYTES = 8 * 1024 * 1024;

export interface Term {
  label: number;
  re: RegExp;
}

export function parseTerms(text: string): Term[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l, i) => {
      const insensitive = l.startsWith("i:");
      const word = (insensitive ? l.slice(2) : l).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "[\\s_-]");
      return { label: i + 1, re: new RegExp(`(?<![A-Za-z0-9])${word}(?![A-Za-z0-9])`, insensitive ? "i" : "") };
    });
}

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

function main(): void {
  const found = lists.filter((l) => existsSync(l));
  if (!found.length) {
    console.log("banned terms: no term lists on this machine, nothing to check");
    return;
  }
  const terms = parseTerms(found.map((l) => readFileSync(l, "utf8")).join("\n"));
  const tracked = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((f) => join(ROOT, f));
  const files = [...tracked];
  const dist = process.env.NEXT_DIST_DIR ?? ".next";
  // Source maps are skipped: they carry third-party libraries' own comments, and are not served as pages.
  if (argv.includes("--build")) {
    const built: string[] = [];
    for (const d of ["static", "server"]) walk(join(ROOT, dist, d), built);
    files.push(...built.filter((f) => !f.endsWith(".map")));
  }

  const hits: string[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const rel = relative(ROOT, file);
    for (const t of terms) if (t.re.test(rel)) hits.push(`${rel}: file name matches term #${t.label}`);
    const size = statSync(file).size;
    if (size > MAX_BYTES) continue;
    const text = readFileSync(file).toString("latin1");
    const lines = text.split("\n");
    for (const t of terms) {
      if (!t.re.test(text)) continue;
      const line = lines.findIndex((l) => t.re.test(l));
      hits.push(`${rel}:${line + 1}: matches term #${t.label}`);
    }
  }
  if (hits.length) {
    console.error(`banned terms: ${hits.length} hit(s) in ${files.length} files`);
    for (const h of hits) console.error(`  ${h}`);
    process.exit(1);
  }
  console.log(`banned terms: clean (${terms.length} terms, ${files.length} files${argv.includes("--build") ? ", build output included" : ""})`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) main();
