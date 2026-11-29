/**
 * Turns metrics + judge results into points. Pure arithmetic: rescoring a
 * saved result with new weights needs no AI (`bench rescore`).
 * bench/rubric.md explains each line; keep the two in sync.
 */
import type { Metrics } from "./metrics.ts";
import type { FactResult, JudgeError, QuestionResult } from "./types.ts";

export const RUBRIC = {
  coverage: { max: 40, credit: { correct: 1, partial: 0.5, wrong: 0, missing: 0 } },
  accuracy: {
    max: 25,
    /** Per point of fact weight stated wrongly. */
    wrongFactPerWeight: 3,
    /** Per verified contradiction the judge found outside the key's wrong versions. */
    judgeError: 2,
    wrongMishearing: 2,
    unknownName: 1,
  },
  questions: { max: 15 },
  cleanliness: {
    max: 20,
    leakWord: 2,
    forbidden: 2,
    misheardInNotes: 1,
    emptyLikely: 0.5,
    termThatIsEntity: 1,
    duplicateQuestion: 1,
    nearDuplicateBullet: 0.5,
  },
} as const;

export interface ScoreLine { points: number; max: number; detail: string }

export interface Score {
  coverage: ScoreLine;
  accuracy: ScoreLine;
  questions: ScoreLine;
  cleanliness: ScoreLine;
  total: number;
  max: number;
  /** False when the judge did not run: coverage and questions are then 0 of 0. */
  judged: boolean;
}

const round = (n: number) => Math.round(n * 10) / 10;

function deduct(max: number, items: [string, number, number][]): ScoreLine {
  let lost = 0;
  const parts: string[] = [];
  for (const [label, count, each] of items) {
    if (count === 0) continue;
    lost += count * each;
    parts.push(`${count} ${label} (-${round(count * each)})`);
  }
  return { points: round(Math.max(0, max - lost)), max, detail: parts.join(", ") || "no deductions" };
}

export function computeScore(
  metrics: Metrics,
  facts: FactResult[],
  questions: QuestionResult[],
  judgeErrors: JudgeError[],
  judged: boolean,
): Score {
  const r = RUBRIC;

  let coverage: ScoreLine;
  if (judged) {
    const total = facts.reduce((n, f) => n + f.weight, 0);
    const got = facts.reduce((n, f) => n + f.weight * r.coverage.credit[f.scoredStatus], 0);
    const counts = (s: string) => facts.filter((f) => f.scoredStatus === s).length;
    coverage = {
      points: round(total ? (got / total) * r.coverage.max : 0),
      max: r.coverage.max,
      detail: `${counts("correct")} correct, ${counts("partial")} partial, ${counts("wrong")} wrong, ${counts("missing")} missing of ${facts.length}`,
    };
  } else {
    coverage = { points: 0, max: 0, detail: "judge not run" };
  }

  const wrongWeight = facts.filter((f) => f.scoredStatus === "wrong").reduce((n, f) => n + f.weight, 0);
  const accuracy = deduct(r.accuracy.max, [
    ["weight of wrong facts", wrongWeight, r.accuracy.wrongFactPerWeight],
    ["other contradictions", judgeErrors.filter((e) => e.verified).length, r.accuracy.judgeError],
    ["wrong mishearing mappings", metrics.accuracy.wrongMishearings.length, r.accuracy.wrongMishearing],
    ["unknown names", metrics.accuracy.unknownNames.length, r.accuracy.unknownName],
  ]);

  let questionLine: ScoreLine;
  if (judged) {
    const open = questions.filter((q) => q.verdict === "open").length;
    const by = (v: string) => questions.filter((q) => q.verdict === v).length;
    questionLine = {
      points: round(questions.length ? (open / questions.length) * r.questions.max : r.questions.max),
      max: r.questions.max,
      detail: `${open} open of ${questions.length} (${by("answered")} answered, ${by("duplicate")} duplicate, ${by("vague")} vague)`,
    };
  } else {
    questionLine = { points: 0, max: 0, detail: "judge not run" };
  }

  const c = metrics.cleanliness;
  const cleanliness = deduct(r.cleanliness.max, [
    ["leaked merge words", c.leakWords.length, r.cleanliness.leakWord],
    ["forbidden patterns", c.forbidden.length, r.cleanliness.forbidden],
    ["misheard spellings in notes", c.misheardInNotes.length, r.cleanliness.misheardInNotes],
    ["empty-likely mis-transcriptions", c.emptyLikely, r.cleanliness.emptyLikely],
    ["terms that are entities", c.termsThatAreEntities.length, r.cleanliness.termThatIsEntity],
    ["duplicate questions", c.duplicateQuestions.length, r.cleanliness.duplicateQuestion],
    ["near-duplicate bullets", c.nearDuplicateBullets.length, r.cleanliness.nearDuplicateBullet],
  ]);

  const lines = [coverage, accuracy, questionLine, cleanliness];
  return {
    coverage,
    accuracy,
    questions: questionLine,
    cleanliness,
    total: round(lines.reduce((n, l) => n + l.points, 0)),
    max: lines.reduce((n, l) => n + l.max, 0),
    judged,
  };
}
