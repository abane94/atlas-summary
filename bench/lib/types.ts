/**
 * Shapes shared by the bench scripts. See bench/README.md for the workflow and
 * bench/rubric.md for how the numbers become a score.
 */

/** One fact the session's notes should contain. */
export interface KeyFact {
  /** Stable kebab-case id, used to line facts up across versions. */
  id: string;
  /** 3 = story hook or major reveal, 2 = important detail, 1 = minor detail. */
  weight: 1 | 2 | 3;
  /** The fact, stated the way a correct summary would state it. */
  fact: string;
  /**
   * Known wrong versions of this fact. A summary that states one of these is
   * marked "wrong", not "missing". Grows as benchmarking finds new mistakes.
   */
  wrong?: string[];
  /** Extra guidance for the judge (what counts as partial, and so on). */
  judgeNote?: string;
}

/** A transcript mishearing whose right answer (or known wrong answer) is known. */
export interface KeyMishearing {
  heard: string;
  /** The intended term, or null if nobody knows. */
  correct: string | null;
  /** Guesses that are known to be wrong. */
  wrongGuesses?: string[];
}

/** A regex that must never match the notes (mis-transcriptions excluded). */
export interface ForbiddenPattern {
  id: string;
  /** JavaScript regex source, matched case-insensitively. */
  pattern: string;
  why: string;
}

/** The answer key for one session. Lives in bench/keys/<date>.json. */
export interface BenchKey {
  date: string;
  /** Transcript the key was written from (repo-relative). */
  transcript: string;
  /** How the key was made and reviewed. Free text. */
  provenance?: string;
  /** Correct spellings of names and terms in this session. */
  canonicalNames: string[];
  facts: KeyFact[];
  mishearings: KeyMishearing[];
  forbidden: ForbiddenPattern[];
}

export type FactStatus = "correct" | "partial" | "wrong" | "missing";
export type QuestionVerdict = "open" | "answered" | "duplicate" | "vague";

export interface FactResult {
  id: string;
  weight: number;
  status: FactStatus;
  /** Quote from the notes the judge based the status on. */
  evidence: string;
  /** The quote was found in the notes. If false, the status is not trusted. */
  evidenceVerified: boolean;
  /** The status after evidence checking; this is what is scored. */
  scoredStatus: FactStatus;
  note: string;
}

export interface QuestionResult {
  id: string;
  /** "session" or the entity name. */
  owner: string;
  text: string;
  verdict: QuestionVerdict;
}

export interface JudgeError {
  quote: string;
  problem: string;
  verified: boolean;
}

export interface UsageSlice {
  calls: number;
  contextTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Everything `bench score` writes for one version. */
export interface BenchResult {
  label: string;
  scoredAt: string;
  merged: { path: string; sha256: string };
  key: { path: string; sha256: string };
  judge: { ran: boolean; backend?: string; model?: string };
  metrics: import("./metrics.ts").Metrics;
  facts: FactResult[];
  questions: QuestionResult[];
  judgeErrors: JudgeError[];
  /** Pipeline cost for this version, if an ai-log folder was found next to it. */
  pipelineUsage?: Record<string, UsageSlice>;
  /** Cost of the judge call itself. */
  benchUsage?: UsageSlice;
  score: import("./score.ts").Score;
}
