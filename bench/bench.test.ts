import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatComparison } from "./lib/compare.ts";
import { checkJudgeOutput, listQuestions, quoteFound, scoredStatus } from "./lib/judge.ts";
import { keyProblems } from "./lib/key.ts";
import { computeMetrics, findUnknownNames, normalize, similarPairs, type MergedLike } from "./lib/metrics.ts";
import { computeScore } from "./lib/score.ts";
import type { BenchKey, BenchResult } from "./lib/types.ts";

function key(overrides: Partial<BenchKey> = {}): BenchKey {
  return {
    date: "2026-01-01",
    transcript: "t.md",
    canonicalNames: ["Sylan", "Glimmen"],
    facts: [
      { id: "eagle", weight: 3, fact: "Walker takes the golden eagle to Allenbu." },
      { id: "orcs", weight: 1, fact: "Orcs smash the rebellions.", wrong: ["orcs run amok"] },
    ],
    mishearings: [{ heard: "Gloom and Zag", correct: null, wrongGuesses: ["Glimmen"] }],
    forbidden: [{ id: "grabbed-glimmen", pattern: "grabbed Glimmen", why: "" }],
    ...overrides,
  };
}

function merged(overrides: Partial<MergedLike> = {}): MergedLike {
  return {
    plotSections: [{ title: "War table", bullets: ["Walker plans to take the golden eagle to Allenbu."] }],
    chronologicalEvents: [],
    entities: {},
    misTranscriptions: [],
    openQuestions: [],
    newTerms: [],
    ...overrides,
  };
}

describe("findUnknownNames", () => {
  it("flags mid-sentence names found nowhere", () => {
    const found = findUnknownNames([{ text: "Gerk fled from the field (Kawaica) toward the roof." }], "gerk fled", []);
    assert.deepEqual(found.map((f) => f.name), ["Kawaica"]);
  });

  it("ignores names in the transcript, known names, acronyms and hyphen suffixes", () => {
    const found = findUnknownNames(
      [{ text: "He met Sylan, a tentacled Northic-like NPC, and the Glimmen crew." }],
      "the northic said hi",
      ["Sylan", "Glimmen"],
    );
    assert.deepEqual(found, []);
  });
});

describe("similarPairs", () => {
  it("pairs identical and heavily overlapping text", () => {
    const pairs = similarPairs(["What caused Dana's panic?", "what caused dana's panic", "Who is Vemir?"], 0.6);
    assert.equal(pairs.length, 1);
  });

  it("does not pair short questions that share only a couple of words", () => {
    assert.deepEqual(similarPairs(["What is Moxie?", "What is Moxie hunting?"], 0.6), []);
  });
});

describe("computeMetrics", () => {
  it("finds forbidden patterns, wrong mishearings and misheard spellings in the notes", () => {
    const m = computeMetrics(
      merged({
        plotSections: [{ title: "Moxie", bullets: ["The Shadow Gale attacked right after he grabbed Glimmen.", "Karoka leads them."] }],
        misTranscriptions: [
          { likely: "Glimmen", heard: ["Gloom and Zag"], notes: "" },
          { likely: "Kuroka", heard: ["Karoka"], notes: "" },
        ],
      }),
      key(),
      "shadow gale attacked gloom and zag karoka",
    );
    assert.deepEqual(m.cleanliness.forbidden.map((h) => h.id), ["grabbed-glimmen"]);
    assert.deepEqual(m.accuracy.wrongMishearings, [{ heard: "Gloom and Zag", likely: "Glimmen", expected: null }]);
    assert.deepEqual(m.cleanliness.misheardInNotes, ["Karoka"]);
  });

  it("only counts duplicate questions within one list", () => {
    const m = computeMetrics(
      merged({
        openQuestions: ["Where was Fenric teleporting to?"],
        entities: { Fenric: { notes: [], openQuestions: ["Where was Fenric teleporting to?"] } },
      }),
      key(),
      "",
    );
    assert.deepEqual(m.cleanliness.duplicateQuestions, []);
  });

  it("flags the real-year and player-absent global patterns", () => {
    const m = computeMetrics(
      merged({ plotSections: [{ title: "x", bullets: ["Dana (player absent) left.", "Defeated on March 3, 2025."] }] }),
      key({ forbidden: [] }),
      "",
    );
    assert.deepEqual(m.cleanliness.forbidden.map((h) => h.id).sort(), ["player-absent", "real-year"]);
  });
});

describe("judge checking", () => {
  it("finds quotes ignoring case and punctuation, and pieces around an ellipsis", () => {
    const hay = normalize("Walker plans to take the golden eagle to Allenbu, hoping for a map.");
    assert.equal(quoteFound("walker plans to take the Golden Eagle", hay), true);
    assert.equal(quoteFound("Walker plans to take the golden … hoping for a map", hay), true);
    assert.equal(quoteFound("Walker sells the eagle", hay), false);
    assert.equal(quoteFound("", hay), false);
  });

  it("downgrades statuses whose quote is not in the notes", () => {
    assert.equal(scoredStatus("correct", false), "partial");
    assert.equal(scoredStatus("partial", false), "missing");
    assert.equal(scoredStatus("wrong", false), "missing");
    assert.equal(scoredStatus("correct", true), "correct");
  });

  it("checks raw judge output against the notes and fills in skipped facts", () => {
    const m = merged({ openQuestions: ["Will the eagle work?"] });
    const raw = JSON.stringify({
      facts: [{ id: "eagle", status: "correct", evidence: "take the golden eagle to Allenbu", note: "" }],
      questions: [{ id: "S1", verdict: "open" }],
      errors: [{ quote: "not in the notes at all", problem: "x" }],
    });
    const out = checkJudgeOutput(raw, key(), m);
    assert.equal(out.facts[0].scoredStatus, "correct");
    assert.equal(out.facts[1].id, "orcs");
    assert.equal(out.facts[1].scoredStatus, "missing");
    assert.equal(out.questions[0].verdict, "open");
    assert.equal(out.errors[0].verified, false);
  });

  it("gives session and entity questions separate ids", () => {
    const qs = listQuestions(merged({ openQuestions: ["a?"], entities: { Moxie: { openQuestions: ["b?", "c?"] } } }));
    assert.deepEqual(qs.map((q) => q.id), ["S1", "E1", "E2"]);
  });
});

describe("computeScore", () => {
  it("weights coverage by fact weight and deducts for problems", () => {
    const m = computeMetrics(merged(), key(), "walker plans to take the golden eagle to allenbu");
    const facts = [
      { id: "eagle", weight: 3, status: "correct", evidence: "", evidenceVerified: true, scoredStatus: "correct", note: "" },
      { id: "orcs", weight: 1, status: "wrong", evidence: "", evidenceVerified: true, scoredStatus: "wrong", note: "" },
    ] as const;
    const score = computeScore(m, [...facts], [], [], true);
    assert.equal(score.coverage.points, 30);
    assert.equal(score.accuracy.points, 22);
    assert.equal(score.questions.points, 15);
    assert.equal(score.max, 100);
  });

  it("leaves AI parts out when the judge did not run", () => {
    const score = computeScore(computeMetrics(merged(), key(), ""), [], [], [], false);
    assert.equal(score.max, 45);
    assert.equal(score.coverage.detail, "judge not run");
  });
});

describe("keyProblems", () => {
  it("accepts a valid key and reports bad weights, duplicate ids and bad regexes", () => {
    assert.deepEqual(keyProblems(key()), []);
    const bad = key({
      facts: [{ id: "a", weight: 5 as 1, fact: "x" }, { id: "a", weight: 1, fact: "y" }],
      forbidden: [{ id: "re", pattern: "(", why: "" }],
    });
    assert.equal(keyProblems(bad).length, 3);
  });
});

describe("formatComparison", () => {
  it("shows facts that differ between versions", () => {
    const base = (label: string, status: "correct" | "missing"): BenchResult => ({
      label,
      scoredAt: label,
      merged: { path: "m", sha256: "x" },
      key: { path: "k", sha256: "same" },
      judge: { ran: true },
      metrics: computeMetrics(merged(), key(), ""),
      facts: [{ id: "eagle", weight: 3, status, evidence: "", evidenceVerified: true, scoredStatus: status, note: "" }],
      questions: [],
      judgeErrors: [],
      score: computeScore(computeMetrics(merged(), key(), ""), [], [], [], true),
    });
    const text = formatComparison([base("v1", "missing"), base("v2", "correct")]);
    assert.match(text, /eagle \(w3\) \|\s+· \|\s+✓ \|/);
  });
});
