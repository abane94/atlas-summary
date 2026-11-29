/**
 * Benchmark summarizer output against a per-session answer key.
 *
 *   npm run bench -- key 2026-11-23                      draft an answer key (AI, reads the transcript once)
 *   npm run bench -- score summaries/2026-11-23 --label v3   score one version (1 AI call; --no-ai for metrics only)
 *   npm run bench -- rescore bench/results/2026-11-23    redo metrics + points, reuse the judge's grades (no AI)
 *   npm run bench -- compare bench/results/2026-11-23    compare saved results (no AI)
 *
 * See bench/README.md.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiBackend, withAiPool } from "../lib/ai.js";
import { startPromptLog } from "../lib/ai/prompt-log.js";
import { contextTokens, usageSummary, withUsagePhase } from "../lib/ai/usage.js";
import { transcriptMarkdownPath } from "../lib/summarize.ts";
import { formatComparison, loadResults } from "./lib/compare.ts";
import { runJudge } from "./lib/judge.ts";
import { draftKey, keyPath, KEYS_DIR, loadKey } from "./lib/key.ts";
import { computeMetrics, type MergedLike } from "./lib/metrics.ts";
import { computeScore } from "./lib/score.ts";
import type { BenchResult, UsageSlice } from "./lib/types.ts";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.join(BENCH_DIR, "results");
const LOG_DIR = ".ai-log-bench";
const DATE_RE = /\d{4}-\d{2}-\d{2}/;

const USAGE = `Usage:
  npm run bench -- key <date> [--transcript <path>] [--force]
      Draft bench/keys/<date>.draft.json from the transcript (1 AI call). Review it, then rename to <date>.json.
  npm run bench -- score <merged.json | folder> --label <name> [--key <file> | --date <date>] [--no-ai] [--model <id>] [--ai-log <dir>]
      Score one version. Writes bench/results/<date>/<label>.json.
  npm run bench -- rescore <result.json | folder>...
      Recompute metrics and points with the current code and key, keeping the judge's grades (no AI).
  npm run bench -- compare <result.json | folder>... [--all-facts]
      Compare saved results (no AI).`;

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (["no-ai", "force", "all-facts"].includes(name)) opts[name] = true;
      else opts[name] = argv[++i] ?? "";
    } else {
      positional.push(arg);
    }
  }
  return { positional, opts };
}

const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);

function resolveMerged(input: string): string {
  const file = fs.existsSync(input) && fs.statSync(input).isDirectory() ? path.join(input, "merged.json") : input;
  if (!fs.existsSync(file)) throw new Error(`No merged.json at ${file}`);
  return file;
}

/** Names already in the vault, so a known entity is never flagged as unknown. */
function vaultNames(): string[] {
  const root = "vault-data";
  if (!fs.existsSync(root)) return [];
  const names: string[] = [];
  for (const dir of fs.readdirSync(root)) {
    const full = path.join(root, dir);
    if (dir === "log" || !fs.statSync(full).isDirectory()) continue;
    for (const file of fs.readdirSync(full)) {
      if (!file.endsWith(".json")) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(full, file), "utf8"));
        if (typeof data.name === "string") names.push(data.name);
        if (Array.isArray(data.aliases)) names.push(...data.aliases.filter((a: unknown) => typeof a === "string"));
      } catch {
        // Not an entity file.
      }
    }
  }
  return names;
}

/** Pipeline cost per phase from a copied .ai-log folder (meta.json per call). */
function readPipelineUsage(dir: string): Record<string, UsageSlice> | undefined {
  if (!fs.existsSync(dir)) return undefined;
  const phases: Record<string, UsageSlice> = {};
  for (const call of fs.readdirSync(dir)) {
    const metaFile = path.join(dir, call, "meta.json");
    if (!fs.existsSync(metaFile)) continue;
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (!meta.usage) continue;
    const slice = (phases[meta.phase ?? "other"] ??= { calls: 0, contextTokens: 0, outputTokens: 0, costUsd: 0 });
    slice.calls++;
    slice.contextTokens += contextTokens(meta.usage);
    slice.outputTokens += meta.usage.outputTokens ?? 0;
    slice.costUsd += meta.usage.costUsd ?? 0;
  }
  return Object.keys(phases).length ? phases : undefined;
}

function keyFor(opts: Record<string, string | boolean>, mergedFile: string): { file: string; date: string } {
  if (typeof opts.key === "string") {
    const key = loadKey(opts.key);
    return { file: opts.key, date: key.date };
  }
  const date = typeof opts.date === "string" ? opts.date : mergedFile.match(DATE_RE)?.[0];
  if (!date) throw new Error("Pass --key <file> or --date <date> (no date in the merged.json path).");
  const file = keyPath(date);
  if (!fs.existsSync(file)) {
    throw new Error(`No answer key at ${file}. Draft one with: npm run bench -- key ${date}`);
  }
  return { file, date };
}

function evaluate(mergedFile: string, keyFile: string, aiLog?: string) {
  const key = loadKey(keyFile);
  const merged = JSON.parse(fs.readFileSync(mergedFile, "utf8")) as MergedLike;
  const transcript = fs.readFileSync(key.transcript, "utf8");
  const metrics = computeMetrics(merged, key, transcript, {
    chunkDir: path.dirname(mergedFile),
    extraKnownNames: vaultNames(),
  });
  const logDir = aiLog ?? path.join(path.dirname(mergedFile), "ai-log");
  return { key, merged, metrics, pipelineUsage: readPipelineUsage(logDir) };
}

function printScore(result: BenchResult, outFile?: string): void {
  const s = result.score;
  const line = (name: string, l: { points: number; max: number; detail: string }) =>
    `  ${name.padEnd(15)} ${l.max ? `${l.points}/${l.max}`.padStart(9) : "-".padStart(9)}  ${l.detail}`;
  console.log(`\n${result.label}: ${s.total}/${s.max}${s.judged ? "" : " (metrics only, judge not run)"}`);
  console.log(line("Coverage", s.coverage));
  console.log(line("Accuracy", s.accuracy));
  console.log(line("Open questions", s.questions));
  console.log(line("Cleanliness", s.cleanliness));
  if (outFile) console.log(`\nWrote ${outFile}\nCompare with: npm run bench -- compare ${path.dirname(outFile)}`);
}

async function cmdKey(positional: string[], opts: Record<string, string | boolean>) {
  const date = positional[0];
  if (!date || !DATE_RE.test(date)) throw new Error("key needs a session date, e.g. 2026-11-23");
  const transcript = typeof opts.transcript === "string" ? opts.transcript : transcriptMarkdownPath(date);
  if (!fs.existsSync(transcript)) throw new Error(`No transcript at ${transcript}`);
  const out = path.join(KEYS_DIR, `${date}.draft.json`);
  if (fs.existsSync(out) && !opts.force) throw new Error(`${out} exists. Pass --force to redraft it.`);
  startPromptLog(LOG_DIR);
  const key = await withAiPool((pool) => withUsagePhase("bench-key", () => draftKey(pool, date, transcript)));
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  fs.writeFileSync(out, JSON.stringify(key, null, 2) + "\n");
  console.log(`Wrote ${out} (${key.facts.length} facts). Review it, then rename it to ${date}.json.`);
}

async function cmdScore(positional: string[], opts: Record<string, string | boolean>) {
  if (!positional[0]) throw new Error("score needs a merged.json or a folder that holds one");
  const label = typeof opts.label === "string" && opts.label ? opts.label : "";
  if (!label) throw new Error("score needs --label <name> (used as the result file name)");
  const mergedFile = resolveMerged(positional[0]);
  const { file: keyFile, date } = keyFor(opts, mergedFile);
  const { key, merged, metrics, pipelineUsage } = evaluate(mergedFile, keyFile, typeof opts["ai-log"] === "string" ? opts["ai-log"] : undefined);

  const judged = !opts["no-ai"];
  let judge = { facts: [], questions: [], errors: [] } as Awaited<ReturnType<typeof runJudge>>;
  let benchUsage: UsageSlice | undefined;
  if (judged) {
    process.env.AI_USAGE = "1";
    startPromptLog(LOG_DIR);
    const model = typeof opts.model === "string" ? opts.model : undefined;
    console.log(`Judging ${mergedFile} against ${keyFile} (${key.facts.length} facts)...`);
    judge = await withAiPool((pool) => withUsagePhase("bench", () => runJudge(pool, key, merged, model)));
    const t = usageSummary().phases.bench;
    if (t) benchUsage = { calls: t.calls, contextTokens: t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens, outputTokens: t.outputTokens, costUsd: t.costUsd };
  }

  const result: BenchResult = {
    label,
    scoredAt: new Date().toISOString(),
    merged: { path: mergedFile, sha256: sha256(mergedFile) },
    key: { path: keyFile, sha256: sha256(keyFile) },
    judge: { ran: judged, ...(judged ? { backend: aiBackend(), model: typeof opts.model === "string" ? opts.model : process.env.CLAUDE_MODEL } : {}) },
    metrics,
    facts: judge.facts,
    questions: judge.questions,
    judgeErrors: judge.errors,
    pipelineUsage,
    benchUsage,
    score: computeScore(metrics, judge.facts, judge.questions, judge.errors, judged),
  };
  const outDir = path.join(RESULTS_DIR, date);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${label}.json`);
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + "\n");
  printScore(result, outFile);
}

function cmdRescore(positional: string[]) {
  if (positional.length === 0) throw new Error("rescore needs result files or a results folder");
  for (const old of loadResults(positional)) {
    const file = path.join(RESULTS_DIR, old.key.path.match(DATE_RE)?.[0] ?? "", `${old.label}.json`);
    if (!fs.existsSync(old.merged.path)) {
      console.warn(`${old.label}: ${old.merged.path} is gone, skipping`);
      continue;
    }
    if (sha256(old.merged.path) !== old.merged.sha256) {
      console.warn(`${old.label}: ${old.merged.path} changed since it was scored; metrics now describe the new file.`);
    }
    if (sha256(old.key.path) !== old.key.sha256) {
      console.warn(`${old.label}: the answer key changed since judging. New or reworded facts need a fresh \`score\`.`);
    }
    const { key, metrics } = evaluate(old.merged.path, old.key.path);
    // Keep the judge's grades; facts added to the key since then count as missing.
    const facts = key.facts.map((f) => old.facts.find((o) => o.id === f.id) ?? {
      id: f.id, weight: f.weight, status: "missing" as const, evidence: "", evidenceVerified: true, scoredStatus: "missing" as const, note: "not judged (added to key later)",
    }).map((f) => ({ ...f, weight: key.facts.find((k) => k.id === f.id)?.weight ?? f.weight }));
    const result: BenchResult = {
      ...old,
      key: { path: old.key.path, sha256: sha256(old.key.path) },
      metrics,
      facts,
      score: computeScore(metrics, facts, old.questions, old.judgeErrors, old.judge.ran),
    };
    fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
    printScore(result);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, opts } = parseArgs(rest);
  switch (command) {
    case "key": return cmdKey(positional, opts);
    case "score": return cmdScore(positional, opts);
    case "rescore": return cmdRescore(positional);
    case "compare":
      if (positional.length === 0) throw new Error("compare needs result files or a results folder");
      console.log(formatComparison(loadResults(positional), { allFacts: Boolean(opts["all-facts"]) }));
      return;
    default:
      console.log(USAGE);
      if (command && command !== "help") process.exitCode = 1;
  }
}

const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
