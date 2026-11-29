/**
 * Answer keys: one per session, in bench/keys/<date>.json. `bench key` drafts
 * one from the transcript with AI (the only step that reads the transcript);
 * a person then reviews it and saves it without the `.draft` suffix.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AiPool } from "../../lib/ai.js";
import type { BenchKey } from "./types.ts";

const BENCH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const KEYS_DIR = path.join(BENCH_DIR, "keys");

export function keyPath(date: string): string {
  return path.join(KEYS_DIR, `${date}.json`);
}

export function loadKey(file: string): BenchKey {
  const key = JSON.parse(fs.readFileSync(file, "utf8")) as BenchKey;
  const problems = keyProblems(key);
  if (problems.length) throw new Error(`${file} is not a valid answer key:\n- ${problems.join("\n- ")}`);
  return key;
}

export function keyProblems(key: BenchKey): string[] {
  const problems: string[] = [];
  if (!key.date) problems.push("missing date");
  if (!key.transcript) problems.push("missing transcript path");
  if (!Array.isArray(key.facts) || key.facts.length === 0) problems.push("facts must be a non-empty array");
  if (!Array.isArray(key.canonicalNames)) problems.push("canonicalNames must be an array");
  if (!Array.isArray(key.mishearings)) problems.push("mishearings must be an array");
  if (!Array.isArray(key.forbidden)) problems.push("forbidden must be an array");
  const ids = new Set<string>();
  for (const fact of key.facts ?? []) {
    if (!fact.id) problems.push(`fact without id: ${JSON.stringify(fact).slice(0, 80)}`);
    else if (ids.has(fact.id)) problems.push(`duplicate fact id ${fact.id}`);
    ids.add(fact.id);
    if (![1, 2, 3].includes(fact.weight)) problems.push(`fact ${fact.id}: weight must be 1, 2 or 3`);
    if (!fact.fact) problems.push(`fact ${fact.id}: empty fact`);
  }
  for (const f of key.forbidden ?? []) {
    try {
      new RegExp(f.pattern, "i");
    } catch {
      problems.push(`forbidden ${f.id}: invalid regex ${f.pattern}`);
    }
  }
  return problems;
}

/** The player/character table from the summarizer's prompt, so the key uses the same names. */
function characterTable(): string {
  const prompt = fs.readFileSync("prompts/recap-prompt.md", "utf8");
  const start = prompt.indexOf("## Characters");
  const end = prompt.indexOf("## Existing");
  return start >= 0 ? prompt.slice(start, end > start ? end : undefined).trim() : "";
}

export async function draftKey(pool: AiPool, date: string, transcriptPath: string): Promise<BenchKey> {
  const template = fs.readFileSync(path.join(BENCH_DIR, "prompts", "key.md"), "utf8");
  const prompt = template
    .replace("{{CHARACTERS}}", characterTable())
    .replace("{{TRANSCRIPT}}", fs.readFileSync(transcriptPath, "utf8"));
  const raw = await pool.run((ai) => ai.runJsonPrompt(prompt, { effort: "high" }));
  const drafted = JSON.parse(raw) as Omit<BenchKey, "date" | "transcript">;
  return {
    date,
    transcript: transcriptPath,
    provenance: `AI draft from ${transcriptPath} on ${new Date().toISOString().slice(0, 10)}. Not yet reviewed.`,
    canonicalNames: drafted.canonicalNames ?? [],
    facts: drafted.facts ?? [],
    mishearings: drafted.mishearings ?? [],
    forbidden: [],
  };
}
