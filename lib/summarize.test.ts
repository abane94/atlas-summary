import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSessionData } from "./session-data-gen.ts";
import { summariesRoot } from "./paths.ts";
import { chunkMetaPath, mergedJsonPath, setSummariesSubdir, summariesDir, summaryChunkPath } from "./summarize.ts";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("summaries subdir", () => {
  afterEach(() => setSummariesSubdir(undefined));

  it("puts every run file under summaries/<date>/<subdir>/", () => {
    assert.equal(summariesDir("2026-11-30"), path.join(summariesRoot(), "2026-11-30"));
    setSummariesSubdir("c200-r1");
    const dir = path.join(summariesRoot(), "2026-11-30", "c200-r1");
    assert.equal(summariesDir("2026-11-30"), dir);
    assert.equal(mergedJsonPath("2026-11-30"), path.join(dir, "merged.json"));
    assert.equal(summaryChunkPath("2026-11-30", 3), path.join(dir, "summary-3.json"));
    assert.equal(chunkMetaPath("2026-11-30"), path.join(dir, "chunks.json"));
  });

  it("rejects names that are not a single safe folder", () => {
    for (const bad of ["", "..", ".", "a/b", "../x", "a b"]) {
      assert.throws(() => setSummariesSubdir(bad), /folder name/, bad);
    }
    setSummariesSubdir("v4.glossary_fix-2");
  });
});

describe("generateSessionData", () => {
  it("reads chunk summaries from the given folder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chunks-"));
    try {
      const chunk = { plotSections: [], chronologicalEvents: [], entities: {}, misTranscriptions: [], openQuestions: [], newTerms: [] };
      fs.writeFileSync(path.join(dir, "summary-0.json"), JSON.stringify(chunk));
      fs.writeFileSync(path.join(dir, "summary-1.json"), JSON.stringify(chunk));
      assert.equal(generateSessionData(dir).summaries.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli --subdir", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", ...args], { cwd: REPO_ROOT, encoding: "utf8" });

  it("refuses to feed the vault from a benchmark run", () => {
    for (const args of [["vault", "2026-11-30"], ["2026-11-30", "--with-vault"], ["2026-11-30", "--only", "vault"]]) {
      const res = cli(...args, "--subdir", "x", "--dry-run");
      assert.equal(res.status, 1, args.join(" "));
      assert.match(res.stderr, /cannot feed the vault/);
    }
  });

  it("rejects a bad folder name before doing anything", () => {
    const res = cli("2026-11-30", "--subdir", "../x", "--dry-run");
    assert.equal(res.status, 1);
    assert.match(res.stderr, /folder name/);
  });
});
