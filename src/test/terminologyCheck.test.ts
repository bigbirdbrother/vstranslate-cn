/**
 * The terminology guardrail: the glossary's banned word list is checked
 * against the sources by a script, so the check has to keep working.
 *
 * The banned words are never spelled out here — the test reads them from the
 * glossary itself. A literal in this file would be a violation of the very
 * rule the test guards.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(__dirname, "../../scripts/check-terms.mjs");
const REPO_ROOT = resolve(__dirname, "../..");

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runScript(args: string[]): RunResult {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

describe("terminology guardrail", () => {
  it("parses the banned word list out of the glossary", () => {
    const result = runScript(["--list", "--json"]);
    expect(result.status).toBe(0);
    const terms = JSON.parse(result.stdout) as string[];
    expect(Array.isArray(terms)).toBe(true);
    expect(terms.length).toBeGreaterThan(0);
    for (const term of terms) {
      expect(term.length).toBeGreaterThan(0);
      expect(term).not.toMatch(/[（(]/);
    }
  });

  it("finds no violation in the working tree", () => {
    const result = runScript([]);
    expect(`${result.stdout}${result.stderr}`).toContain("clean");
    expect(result.status).toBe(0);
  });

  it("fails and names the word when a violation is planted", () => {
    const terms = JSON.parse(runScript(["--list", "--json"]).stdout) as string[];
    const word = terms[0];
    const directory = mkdtempSync(join(tmpdir(), "terms-"));
    const file = join(directory, "sample.ts");
    writeFileSync(file, `const label = "${word}";\n`, "utf8");
    try {
      const result = runScript(["--path", directory]);
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(word);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets a line opt out when it has to name the word", () => {
    const terms = JSON.parse(runScript(["--list", "--json"]).stdout) as string[];
    const word = terms[0];
    const directory = mkdtempSync(join(tmpdir(), "terms-"));
    const file = join(directory, "sample.ts");
    writeFileSync(file, `const label = "${word}"; // terms-allow\n`, "utf8");
    try {
      const result = runScript(["--path", directory]);
      expect(result.status).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("treats a quoted word as a citation when citations are allowed", () => {
    const terms = JSON.parse(runScript(["--list", "--json"]).stdout) as string[];
    const word = terms[0];
    const directory = mkdtempSync(join(tmpdir(), "terms-"));
    const file = join(directory, "sample.ts");
    writeFileSync(file, `const label = "「${word}」";\n`, "utf8");
    try {
      expect(runScript(["--path", directory]).status).toBe(1);
      expect(runScript(["--path", directory, "--allow-citations"]).status).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("still catches an unquoted word next to a quoted one", () => {
    const terms = JSON.parse(runScript(["--list", "--json"]).stdout) as string[];
    const word = terms[0];
    const directory = mkdtempSync(join(tmpdir(), "terms-"));
    const file = join(directory, "sample.ts");
    writeFileSync(file, `const label = "「${word}」";\n// 用了 ${word} 这个词\n`, "utf8");
    try {
      const result = runScript(["--path", directory, "--allow-citations"]);
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain(word);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
