/**
 * The one AI step in scoring: grade a single version's notes against the
 * session's answer key. The judge never sees the transcript or another
 * version. Every quote it gives is checked against the notes in code, and a
 * status whose quote is not found is downgraded (see scoredStatus).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AiPool } from "../../lib/ai.js";
import { normalize, type MergedLike } from "./metrics.ts";
import type { BenchKey, FactResult, FactStatus, JudgeError, QuestionResult, QuestionVerdict } from "./types.ts";

const PROMPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "judge.md");

export interface QuestionItem { id: string; owner: string; text: string }

/** Every open question, with ids the judge answers by. S = session, E = entity. */
export function listQuestions(merged: MergedLike): QuestionItem[] {
  const out: QuestionItem[] = [];
  (merged.openQuestions ?? []).forEach((text, i) => out.push({ id: `S${i + 1}`, owner: "session", text }));
  let n = 0;
  for (const [name, entity] of Object.entries(merged.entities ?? {})) {
    for (const text of entity.openQuestions ?? []) out.push({ id: `E${++n}`, owner: name, text });
  }
  return out;
}

/**
 * The notes as compact text (cheaper than JSON). Mis-transcriptions and new
 * terms are left out: they are scored in code.
 */
export function notesForJudge(merged: MergedLike): string {
  const lines: string[] = [];
  for (const section of merged.plotSections ?? []) {
    lines.push(`### ${section.title}`);
    for (const b of section.bullets ?? []) lines.push(`- ${b}`);
  }
  lines.push("", "### Chronology");
  for (const e of merged.chronologicalEvents ?? []) lines.push(`- ${e}`);
  lines.push("", "### Entity notes");
  for (const [name, entity] of Object.entries(merged.entities ?? {})) {
    const facts = [...(entity.notes ?? []), ...(entity.titles ?? []), ...(entity.personality ?? []), ...(entity.quotesThemes ?? [])];
    if (facts.length) lines.push(`${name}:`, ...facts.map((f) => `  - ${f}`));
  }
  return lines.join("\n");
}

export function buildJudgePrompt(key: BenchKey, merged: MergedLike): string {
  const facts = key.facts.map((f) => {
    const parts = [`- [${f.id}] ${f.fact}`];
    if (f.wrong?.length) parts.push(`  Known wrong versions: ${f.wrong.map((w) => JSON.stringify(w)).join("; ")}`);
    if (f.judgeNote) parts.push(`  Judge note: ${f.judgeNote}`);
    return parts.join("\n");
  });
  const questions = listQuestions(merged).map((q) => `- [${q.id}] (${q.owner}) ${q.text}`);
  return fs.readFileSync(PROMPT_PATH, "utf8")
    .replace("{{FACTS}}", facts.join("\n"))
    .replace("{{NOTES}}", notesForJudge(merged))
    .replace("{{QUESTIONS}}", questions.length ? questions.join("\n") : "(none)");
}

/**
 * True if the quote appears in the notes, ignoring case, punctuation and
 * spacing. A quote with an ellipsis passes if every piece of 15+ characters
 * appears.
 */
export function quoteFound(quote: string, haystackNormalized: string): boolean {
  const ELLIPSIS = /\.\.\.|…/;
  const pieces = ELLIPSIS.test(quote)
    ? quote.split(ELLIPSIS).map(normalize).filter((p) => p.length >= 15)
    : [normalize(quote)].filter(Boolean);
  if (pieces.length === 0) return false;
  return pieces.every((p) => haystackNormalized.includes(p));
}

/**
 * A status is only trusted when its quote is in the notes. Without one:
 * correct → partial (something matched, but unproven), partial → missing,
 * wrong → missing (an error must be shown to count).
 */
export function scoredStatus(status: FactStatus, verified: boolean): FactStatus {
  if (verified || status === "missing") return status;
  return status === "correct" ? "partial" : "missing";
}

const STATUSES = new Set<FactStatus>(["correct", "partial", "wrong", "missing"]);
const VERDICTS = new Set<QuestionVerdict>(["open", "answered", "duplicate", "vague"]);

export interface JudgeOutput { facts: FactResult[]; questions: QuestionResult[]; errors: JudgeError[] }

/** Turn the judge's raw JSON into checked results. Facts it skipped count as missing. */
export function checkJudgeOutput(raw: string, key: BenchKey, merged: MergedLike): JudgeOutput {
  const parsed = JSON.parse(raw) as {
    facts?: { id: string; status: string; evidence?: string; note?: string }[];
    questions?: { id: string; verdict: string }[];
    errors?: { quote: string; problem: string }[];
  };
  const haystack = normalize(notesForJudge(merged) + "\n" + listQuestions(merged).map((q) => q.text).join("\n"));
  const byId = new Map((parsed.facts ?? []).map((f) => [f.id, f]));

  const facts: FactResult[] = key.facts.map((fact) => {
    const got = byId.get(fact.id);
    const status: FactStatus = got && STATUSES.has(got.status as FactStatus) ? (got.status as FactStatus) : "missing";
    const evidence = got?.evidence ?? "";
    const verified = status === "missing" ? true : evidence !== "" && quoteFound(evidence, haystack);
    return {
      id: fact.id,
      weight: fact.weight,
      status,
      evidence,
      evidenceVerified: verified,
      scoredStatus: scoredStatus(status, verified),
      note: got ? (got.note ?? "") : "judge did not grade this fact",
    };
  });

  const verdicts = new Map((parsed.questions ?? []).map((q) => [q.id, q.verdict]));
  const questions: QuestionResult[] = listQuestions(merged).map((q) => {
    const v = verdicts.get(q.id) as QuestionVerdict | undefined;
    return { ...q, verdict: v && VERDICTS.has(v) ? v : "open" };
  });

  const errors: JudgeError[] = (parsed.errors ?? []).map((e) => ({
    quote: e.quote ?? "",
    problem: e.problem ?? "",
    verified: quoteFound(e.quote ?? "", haystack),
  }));

  return { facts, questions, errors };
}

export async function runJudge(pool: AiPool, key: BenchKey, merged: MergedLike, model?: string): Promise<JudgeOutput> {
  const prompt = buildJudgePrompt(key, merged);
  const raw = await pool.run((ai) => ai.runJsonPrompt(prompt, { effort: "medium", ...(model ? { model } : {}) }));
  return checkJudgeOutput(raw, key, merged);
}
