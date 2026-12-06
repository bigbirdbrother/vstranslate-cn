#!/usr/bin/env node
/**
 * Terminology guardrail.
 *
 * The glossary is the single source of truth for the project's vocabulary.
 * Each entry lists words the project deliberately does NOT use. This script
 * parses those lists and fails when a banned word shows up in the sources,
 * the docs or the package manifest.
 *
 * Why a script and not a review rule: a banned word is a fixed, syntactic
 * pattern. A reviewer has to spot it by eye every time, which is exactly how
 * it slipped into the manifest in one review round and into the source in
 * another. A check either passes or fails — it never gets tired.
 *
 * Usage:
 *   node scripts/check-terms.mjs                # scan the working tree
 *   node scripts/check-terms.mjs --path <dir>   # scan other paths (repeatable)
 *   node scripts/check-terms.mjs --tracker      # scan issue bodies via gh
 *   node scripts/check-terms.mjs --list --json  # print the parsed word list
 *
 * The working tree is scanned strictly. Issue bodies are scanned with one
 * exemption: an occurrence inside a quoted span counts as a citation of the
 * word (issue bodies point at the glossary that way) and is not a violation.
 * `--allow-citations` turns the same exemption on for a path scan. A line
 * that has to name the word can opt out in either mode with a `terms-allow`
 * marker.
 *
 * Exit code is 1 when a violation is found, 0 otherwise.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GLOSSARY_PATH = join(REPO_ROOT, "GLOSSARY.md");
const SELF_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "check-terms.mjs");

/** Paths scanned by default. The glossary itself is the source, never a target. */
const DEFAULT_TARGETS = [
  "src",
  "docs",
  "examples",
  "scripts",
  "AGENTS.md",
  "README.md",
  "CHANGELOG.md",
  "package.json",
];

const SCAN_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".yml",
  ".yaml",
]);

const SKIP_DIRECTORIES = new Set([
  ".git",
  ".vscode-test",
  "coverage",
  "dist",
  "node_modules",
  "out",
]);

/**
 * Parses the banned word list out of the glossary.
 *
 * An entry looks like `_Avoid_: word1、word2` and may carry a parenthetical
 * explanation of the word ("keep this one for ..."). The explanation is not
 * part of the word, so it is stripped before the list is split.
 */
export function extractAvoidTerms(glossaryText) {
  const terms = [];
  for (const rawLine of glossaryText.split(/\r?\n/)) {
    const match = /^_Avoid_:\s*(.+)$/.exec(rawLine.trim());
    if (!match) {
      continue;
    }
    let rest = match[1]
      .replace(/（[^）]*）/g, "")
      .replace(/\([^)]*\)/g, "")
      .replace(/[""][^""]*[""]/g, "")
      .replace(/「[^」]*」/g, "");
    for (const part of rest.split(/[、,，;；]/)) {
      const term = part.trim();
      if (term) {
        terms.push(term);
      }
    }
  }
  return [...new Set(terms)];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Latin words match case-insensitively, CJK words match exactly. */
function buildMatcher(term) {
  return new RegExp(escapeRegExp(term), /[a-z]/i.test(term) ? "gi" : "g");
}

function listFiles(target) {
  const absolute = resolve(REPO_ROOT, target);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    return [];
  }
  if (stats.isFile()) {
    return [absolute];
  }
  const found = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) {
        continue;
      }
      found.push(...listFiles(join(relative(REPO_ROOT, absolute), entry.name)));
      continue;
    }
    if (!SCAN_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      continue;
    }
    found.push(join(absolute, entry.name));
  }
  return found;
}

/** A line may opt out explicitly; used where a word has to be named. */
const ALLOW_MARKER = "terms-allow";

/** Quoted spans of a line — the places where a word is being talked about. */
const QUOTE_PATTERNS = [
  /「[^」]*」/g,
  /『[^』]*』/g,
  /`[^`]*`/g,
  /"[^"]*"/g,
  /'[^']*'/g,
];

/** The quoted spans of a line, with the position each one covers. */
function quotedSpans(line) {
  const spans = [];
  for (const pattern of QUOTE_PATTERNS) {
    for (const match of line.matchAll(pattern)) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
      });
    }
  }
  return spans;
}

/**
 * Tells whether an occurrence is a citation rather than a usage.
 *
 * Issue bodies quote the glossary to point at the banned word itself
 * ("the `行内浮层` entry lists `装饰`"). Such a citation is not a violation.
 * A quoted span counts as a citation for the words inside it, and the
 * glossary's own list (`_Avoid_: ...`) is a citation for everything that
 * follows it on that line.
 */
function isCitation(line, spans, term, start, end) {
  const marker = line.indexOf("_Avoid_:");
  if (marker >= 0 && start >= marker) {
    return true;
  }
  const needle = /[a-z]/i.test(term) ? term.toLowerCase() : term;
  for (const span of spans) {
    if (start < span.start || end > span.end) {
      continue;
    }
    const text = /[a-z]/i.test(term) ? span.text.toLowerCase() : span.text;
    if (text.includes(needle)) {
      return true;
    }
  }
  return false;
}

function scanText(text, terms, { allowCitations = false } = {}) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes(ALLOW_MARKER)) {
      return;
    }
    const spans = allowCitations ? quotedSpans(line) : [];
    for (const term of terms) {
      const matcher = buildMatcher(term);
      let match = matcher.exec(line);
      while (match !== null) {
        const citation =
          allowCitations && isCitation(line, spans, term, match.index, match.index + match[0].length);
        if (!citation) {
          hits.push({
            line: index + 1,
            term,
            snippet: line.trim().slice(0, 120),
          });
          break;
        }
        match = matcher.exec(line);
      }
    }
  });
  return hits;
}

function report(hits) {
  console.error(`terminology: ${hits.length} violation(s)`);
  for (const hit of hits) {
    console.error(`  ${hit.label}:${hit.line}: [${hit.term}] ${hit.snippet}`);
  }
}

function scanWorkingTree(targets, terms, { allowCitations = false } = {}) {
  const hits = [];
  for (const target of targets) {
    for (const file of listFiles(target)) {
      if (resolve(file) === SELF_PATH) {
        continue;
      }
      const text = readFileSync(file, "utf8");
      for (const hit of scanText(text, terms, { allowCitations })) {
        hits.push({
          ...hit,
          label: relative(REPO_ROOT, file),
        });
      }
    }
  }
  return hits;
}

function scanTracker(terms) {
  const raw = execFileSync(
    "gh",
    ["issue", "list", "--state", "all", "--limit", "200", "--json", "number,title,body"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const issues = JSON.parse(raw);
  const hits = [];
  for (const issue of issues) {
    const text = issue.body || "";
    for (const hit of scanText(text, terms, { allowCitations: true })) {
      hits.push({
        ...hit,
        label: `issue #${issue.number} ${issue.title}`,
      });
    }
  }
  return hits;
}

function parseArgs(argv) {
  const options = { list: false, json: false, tracker: false, allowCitations: false, paths: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--list") {
      options.list = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--tracker") {
      options.tracker = true;
    } else if (arg === "--allow-citations") {
      options.allowCitations = true;
    } else if (arg === "--path") {
      index += 1;
      if (index < argv.length) {
        options.paths.push(argv[index]);
      }
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const terms = extractAvoidTerms(readFileSync(GLOSSARY_PATH, "utf8"));

  if (options.list) {
    if (options.json) {
      console.log(JSON.stringify(terms));
    } else {
      for (const term of terms) {
        console.log(term);
      }
    }
    return 0;
  }

  if (options.tracker) {
    const hits = scanTracker(terms);
    if (hits.length > 0) {
      report(hits);
      return 1;
    }
    console.log(`terminology: clean (${terms.length} banned words, tracker)`);
    return 0;
  }

  const targets = options.paths.length > 0 ? options.paths : DEFAULT_TARGETS;
  const hits = scanWorkingTree(targets, terms, { allowCitations: options.allowCitations });
  if (hits.length > 0) {
    report(hits);
    return 1;
  }
  console.log(`terminology: clean (${terms.length} banned words, ${targets.length} targets)`);
  return 0;
}

process.exit(main());
