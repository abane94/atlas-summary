import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setting } from "../lib/config.ts";
import { summariesRoot } from "../lib/paths.ts";
import { loadResultFiles } from "./lib/compare.ts";
import { computeMetrics } from "./lib/metrics.ts";
import { computeScore } from "./lib/score.ts";
import { expandRuns, formatSuiteSummary, groupResults, parseSuite, spread, suiteProblems, variantOf } from "./lib/suite.ts";
import type { BenchKey, BenchResult, FactStatus } from "./lib/types.ts";

const key: BenchKey = {
  date: "2026-01-01",
  transcript: "t.md",
  canonicalNames: [],
  facts: [{ id: "eagle", weight: 3, fact: "x" }],
  mishearings: [],
  forbidden: [],
};
const metrics = computeMetrics(
  { plotSections: [], chronologicalEvents: [], entities: {}, misTranscriptions: [], openQuestions: [], newTerms: [] },
  key,
  "",
);

function result(label: string, status: FactStatus, total: number, costUsd?: number): BenchResult {
  const score = computeScore(metrics, [], [], [], true);
  return {
    label,
    scoredAt: label,
    merged: { path: "m", sha256: "x" },
    key: { path: "k", sha256: "same" },
    judge: { ran: true },
    metrics,
    facts: [{ id: "eagle", weight: 3, status, evidence: "", evidenceVerified: true, scoredStatus: status, note: "" }],
    questions: [],
    judgeErrors: [],
    ...(costUsd === undefined ? {} : { pipelineUsage: { chunks: { calls: 1, contextTokens: 1, outputTokens: 1, costUsd } } }),
    score: { ...score, total },
  };
}

const valid = {
  dates: ["2026-11-30"],
  repeat: 2,
  runs: [
    { name: "c100", set: { CHUNK_SIZE: 100 } },
    { name: "c200", set: { CHUNK_SIZE: "200" }, repeat: 3 },
  ],
};

describe("suite config", () => {
  it("accepts a valid suite and fills defaults", () => {
    const suite = parseSuite(valid, "bench/suites/chunk-size.json");
    assert.equal(suite.name, "chunk-size");
    assert.deepEqual(suite.runs.map((r) => [r.name, r.repeat, r.set.CHUNK_SIZE]), [["c100", 2, "100"], ["c200", 3, "200"]]);
  });

  it("reports bad dates, names, repeats, unknown settings and bad values", () => {
    const problems = suiteProblems({
      dates: ["11-30"],
      repeat: 0,
      extra: true,
      runs: [
        { name: "a/b" },
        { name: "c100-r1" },
        { name: "dup" },
        { name: "dup", set: { NOPE: 1 } },
        { name: "bad", set: { CHUNK_SIZE: -5 } },
      ],
    });
    const text = problems.join("\n");
    for (const expected of [/bad date "11-30"/, /repeat must be a positive integer/, /unknown field "extra"/, /runs\[0\]\.name must be a folder name/, /must not end in -r<number>/, /duplicate name "dup"/, /Unknown setting "NOPE"/, /CHUNK_SIZE must be a positive integer/]) {
      assert.match(text, expected);
    }
  });

  it("leaves no setting override behind after validating", () => {
    suiteProblems(valid);
    assert.equal(setting("chunkSize"), 200);
  });
});

describe("expandRuns", () => {
  it("plans date × variant × repeat with subdir paths and --set values", () => {
    const runs = expandRuns(parseSuite(valid, "s.json"));
    assert.deepEqual(runs.map((r) => r.label), ["c100-r1", "c100-r2", "c200-r1", "c200-r2", "c200-r3"]);
    assert.equal(runs[0].runDir, path.join(summariesRoot(), "2026-11-30", "c100-r1"));
    assert.equal(runs[0].mergedFile, path.join(summariesRoot(), "2026-11-30", "c100-r1", "merged.json"));
    assert.deepEqual(runs[4].set, ["CHUNK_SIZE=200"]);
  });
});

describe("suite report", () => {
  it("groups results by variant", () => {
    assert.equal(variantOf("c100-r12"), "c100");
    assert.equal(variantOf("v3-fixes"), "v3-fixes");
    const groups = groupResults([result("c100-r1", "correct", 80), result("c200-r1", "correct", 70), result("c100-r2", "correct", 90)]);
    assert.deepEqual([...groups.entries()].map(([k, v]) => [k, v.length]), [["c100", 2], ["c200", 1]]);
  });

  it("computes mean, min and max", () => {
    assert.deepEqual(spread([80, 90, 70]), { mean: 80, min: 70, max: 90, n: 3 });
    assert.equal(spread([]), undefined);
  });

  it("averages repeats and shows facts whose credit differs", () => {
    const text = formatSuiteSummary([
      result("c100-r1", "correct", 80, 2),
      result("c100-r2", "missing", 90, 4),
      result("c200-r1", "correct", 70, 1),
      result("c200-r2", "correct", 70, 1),
    ]);
    assert.match(text, /\| Total\s+\|\s+85\.0 \(80\.0–90\.0\) \|\s+70\.0 \|/);
    assert.match(text, /\| Pipeline cost\s+\|\s+\$3\.00 \(\$2\.00–\$4\.00\) \|\s+\$1\.00 \|/);
    assert.match(text, /eagle \(w3\) \|\s+1\/2 \|\s+2\/2 \|/);
  });
});

describe("loadResultFiles", () => {
  it("returns each result's source file and skips subfolders", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-results-"));
    try {
      fs.writeFileSync(path.join(dir, "v2.json"), JSON.stringify(result("v2", "correct", 1)));
      fs.writeFileSync(path.join(dir, "v10.json"), JSON.stringify(result("v10", "correct", 1)));
      fs.mkdirSync(path.join(dir, "suite.json"));
      const loaded = loadResultFiles([dir]);
      assert.deepEqual(loaded.map((r) => [r.result.label, path.basename(r.file)]), [["v2", "v2.json"], ["v10", "v10.json"]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
