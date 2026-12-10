/**
 * Benchmark summarizer output against a per-session answer key.
 *
 *   npm run bench -- key 2026-11-23                      draft an answer key (AI, reads the transcript once)
 *   npm run bench -- score summaries/2026-11-23 --label v3   score one version (1 AI call; --no-ai for metrics only)
 *   npm run bench -- rescore bench/results/2026-11-23    redo metrics + points, reuse the judge's grades (no AI)
 *   npm run bench -- compare bench/results/2026-11-23    compare saved results (no AI)
 *   npm run bench -- suite bench/suites/chunk-size.json  key → pipeline runs → scores → per-variant report
 *
 * See bench/README.md.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { aiBackend, withAiPool } from "../lib/ai.js";
import { startPromptLog } from "../lib/ai/prompt-log.js";
import { contextTokens, usageSummary, withUsagePhase } from "../lib/ai/usage.js";
import { transcriptMarkdownPath } from "../lib/summarize.ts";
import { benchAiLogDir, benchKeysDir, benchResultsDir, campaignPath, campaignRelative, REPO_ROOT, vaultDataDir } from "../lib/paths.ts";
import { formatComparison, loadResultFiles, loadResults } from "./lib/compare.ts";
import { runJudge } from "./lib/judge.ts";
import { draftKey, keyPath, loadKey } from "./lib/key.ts";
import { computeMetrics, type MergedLike } from "./lib/metrics.ts";
import { computeScore } from "./lib/score.ts";
import { expandRuns, formatSuiteSummary, loadSuite, suiteResultsDir, type PlannedRun, type Suite } from "./lib/suite.ts";
import type { BenchResult, UsageSlice } from "./lib/types.ts";

const DATE_RE = /\d{4}-\d{2}-\d{2}/;

const USAGE = `Usage:
  npm run bench -- key <date> [--transcript <path>] [--force]
      Draft bench/keys/<date>.draft.json from the transcript (1 AI call). Review it, then rename to <date>.json.
  npm run bench -- score <merged.json | folder> --label <name> [--key <file> | --date <date>] [--no-ai] [--model <id>] [--ai-log <dir>] [--out-dir <dir>]
      Score one version. Writes bench/results/<date>/<label>.json (or <out-dir>/<label>.json).
  npm run bench -- rescore <result.json | folder>...
      Recompute metrics and points with the current code and key, keeping the judge's grades (no AI).
  npm run bench -- compare <result.json | folder>... [--all-facts]
      Compare saved results (no AI).
  npm run bench -- suite <suite.json> [--dry-run] [--use-draft] [--force] [--rescore] [--no-ai] [--report-only]
      Draft missing keys (then stop for review), run every variant × repeat into
      summaries/<date>/<run>-r<i>/, score each run to bench/results/<date>/<suite>/, and
      write a per-variant report there (summary.md, gitignored). Re-run to resume.
      --report-only rebuilds summary.md from the saved results only (no runs, no AI).`;

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (["no-ai", "force", "all-facts", "dry-run", "use-draft", "rescore", "report-only"].includes(name)) opts[name] = true;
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
  const root = vaultDataDir();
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
  const transcript = fs.readFileSync(campaignPath(key.transcript), "utf8");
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

const draftKeyPath = (date: string) => path.join(benchKeysDir(), `${date}.draft.json`);

/** Draft bench/keys/<date>.draft.json from the transcript (1 AI call). Returns its path. */
async function draftKeyFile(date: string, options: { transcript?: string; force?: boolean } = {}): Promise<string> {
  const transcript = options.transcript ?? transcriptMarkdownPath(date);
  if (!fs.existsSync(transcript)) throw new Error(`No transcript at ${transcript}`);
  const out = draftKeyPath(date);
  if (fs.existsSync(out) && !options.force) throw new Error(`${out} exists. Pass --force to redraft it.`);
  startPromptLog(benchAiLogDir());
  const key = await withAiPool((pool) => withUsagePhase("bench-key", () => draftKey(pool, date, transcript)));
  fs.mkdirSync(benchKeysDir(), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(key, null, 2) + "\n");
  console.log(`Wrote ${out} (${key.facts.length} facts). Review it, then rename it to ${date}.json.`);
  return out;
}

async function cmdKey(positional: string[], opts: Record<string, string | boolean>) {
  const date = positional[0];
  if (!date || !DATE_RE.test(date)) throw new Error("key needs a session date, e.g. 2026-11-23");
  await draftKeyFile(date, { transcript: typeof opts.transcript === "string" ? opts.transcript : undefined, force: Boolean(opts.force) });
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
    startPromptLog(benchAiLogDir());
    const model = typeof opts.model === "string" ? opts.model : undefined;
    console.log(`Judging ${mergedFile} against ${keyFile} (${key.facts.length} facts)...`);
    judge = await withAiPool((pool) => withUsagePhase("bench", () => runJudge(pool, key, merged, model)));
    const t = usageSummary().phases.bench;
    if (t) benchUsage = { calls: t.calls, contextTokens: t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens, outputTokens: t.outputTokens, costUsd: t.costUsd };
  }

  const result: BenchResult = {
    label,
    scoredAt: new Date().toISOString(),
    // Stored relative to the campaign folder so results survive moving it.
    merged: { path: campaignRelative(mergedFile), sha256: sha256(mergedFile) },
    key: { path: campaignRelative(keyFile), sha256: sha256(keyFile) },
    judge: { ran: judged, ...(judged ? { backend: aiBackend(), model: typeof opts.model === "string" ? opts.model : process.env.CLAUDE_MODEL } : {}) },
    metrics,
    facts: judge.facts,
    questions: judge.questions,
    judgeErrors: judge.errors,
    pipelineUsage,
    benchUsage,
    score: computeScore(metrics, judge.facts, judge.questions, judge.errors, judged),
  };
  const outDir = typeof opts["out-dir"] === "string" && opts["out-dir"] ? opts["out-dir"] : path.join(benchResultsDir(), date);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${label}.json`);
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + "\n");
  printScore(result, outFile);
}

function cmdRescore(positional: string[]) {
  if (positional.length === 0) throw new Error("rescore needs result files or a results folder");
  // Write each result back to the file it came from (suite results live in subfolders).
  for (const { file, result: old } of loadResultFiles(positional)) {
    // Stored paths are campaign-relative (older results may hold absolute ones).
    const mergedFile = campaignPath(old.merged.path);
    const keyFile = campaignPath(old.key.path);
    if (!fs.existsSync(mergedFile)) {
      console.warn(`${old.label}: ${old.merged.path} is gone, skipping`);
      continue;
    }
    if (sha256(mergedFile) !== old.merged.sha256) {
      console.warn(`${old.label}: ${old.merged.path} changed since it was scored; metrics now describe the new file.`);
    }
    if (sha256(keyFile) !== old.key.sha256) {
      console.warn(`${old.label}: the answer key changed since judging. New or reworded facts need a fresh \`score\`.`);
    }
    const { key, metrics } = evaluate(mergedFile, keyFile);
    // Keep the judge's grades; facts added to the key since then count as missing.
    const facts = key.facts.map((f) => old.facts.find((o) => o.id === f.id) ?? {
      id: f.id, weight: f.weight, status: "missing" as const, evidence: "", evidenceVerified: true, scoredStatus: "missing" as const, note: "not judged (added to key later)",
    }).map((f) => ({ ...f, weight: key.facts.find((k) => k.id === f.id)?.weight ?? f.weight }));
    const result: BenchResult = {
      ...old,
      key: { path: old.key.path, sha256: sha256(keyFile) },
      metrics,
      facts,
      score: computeScore(metrics, facts, old.questions, old.judgeErrors, old.judge.ran),
    };
    fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
    printScore(result);
  }
}

/** Run a repo script with node and inherited output; throw if it fails. */
function runNode(args: string[], what: string, env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(process.execPath, args, { cwd: REPO_ROOT, stdio: "inherit", env });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${what} failed (exit ${res.status}). Re-run the suite to resume.`);
}

/**
 * The settings a run folder was made with, saved as suite-run.json. A rerun
 * resumes the folder only if the settings still match, so editing a variant
 * in the config can't silently mix chunks made with different settings.
 */
function checkRunSettings(run: PlannedRun, force: boolean, dryRun: boolean): void {
  const file = path.join(run.runDir, "suite-run.json");
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { set: string[] };
    if (JSON.stringify(saved.set) !== JSON.stringify(run.set) && !force) {
      throw new Error(
        `${campaignRelative(run.runDir)} was made with --set ${saved.set.join(" ") || "(none)"}, the suite now says ${run.set.join(" ") || "(none)"}. Pass --force to redo it.`,
      );
    }
  }
  if (dryRun) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ label: run.label, set: run.set }, null, 2) + "\n");
}

async function cmdSuite(positional: string[], opts: Record<string, string | boolean>) {
  if (!positional[0]) throw new Error("suite needs a suite file, e.g. bench/suites/chunk-size.json");
  const suite = loadSuite(positional[0]);
  const planned = expandRuns(suite);
  const dryRun = Boolean(opts["dry-run"]);
  const force = Boolean(opts.force);
  const noAi = Boolean(opts["no-ai"]);
  const model = typeof opts.model === "string" ? opts.model : suite.judgeModel;
  console.log(`Suite ${suite.name}: ${suite.dates.join(", ")} × ${suite.runs.map((r) => `${r.name}×${r.repeat}`).join(", ")} = ${planned.length} pipeline runs`);
  if (opts["report-only"]) {
    writeSuiteReports(suite, planned);
    return;
  }

  // 1. Answer keys. A fresh draft needs a person's review before it is trusted.
  console.log("\n# 1/4 Answer keys");
  const keyFiles = new Map<string, string>();
  const waiting: string[] = [];
  for (const date of suite.dates) {
    const reviewed = keyPath(date);
    const draft = draftKeyPath(date);
    if (fs.existsSync(reviewed)) {
      console.log(`${date}: ${campaignRelative(reviewed)}`);
      keyFiles.set(date, reviewed);
      continue;
    }
    if (!fs.existsSync(draft)) {
      if (dryRun) {
        console.log(`${date}: no key; would draft ${campaignRelative(draft)} (1 AI call)`);
        continue;
      }
      console.log(`${date}: no key; drafting one from the transcript...`);
      await draftKeyFile(date);
    }
    if (opts["use-draft"]) {
      console.log(`${date}: using the unreviewed draft ${campaignRelative(draft)} (--use-draft)`);
      keyFiles.set(date, draft);
    } else {
      waiting.push(`${date}: review ${campaignRelative(draft)}, then rename it to ${date}.json (or pass --use-draft)`);
    }
  }
  if (waiting.length > 0) {
    console.log(`\nStopping before the pipeline runs: the answer key needs review.\n- ${waiting.join("\n- ")}\nThen run the same command again.`);
    if (!dryRun) return;
  }

  // 2. Pipeline runs, one at a time (each run already uses AI_CONCURRENCY workers).
  console.log("\n# 2/4 Pipeline runs");
  // Each run logs to its own <runDir>/ai-log/, so a shell AI_LOG_DIR must not leak in.
  const childEnv = { ...process.env };
  delete childEnv.AI_LOG_DIR;
  for (const run of planned) {
    const sets = run.set.flatMap((s) => ["--set", s]);
    const cliArgs = ["src/cli.ts", run.date, "--subdir", run.label, ...sets];
    const done = fs.existsSync(run.mergedFile);
    if (dryRun) {
      console.log(`\n${campaignRelative(run.runDir)}: ${done && !force ? "done" : force ? "would delete and redo" : "would run"}`);
      if (!done || force) runNode([...cliArgs, "--dry-run", ...(force ? ["--force"] : [])], `${run.label} dry run`, childEnv);
      continue;
    }
    if (force && fs.existsSync(run.runDir)) {
      fs.rmSync(run.runDir, { recursive: true, force: true });
      console.log(`Deleted ${campaignRelative(run.runDir)} (--force)`);
    }
    checkRunSettings(run, force, dryRun);
    if (fs.existsSync(run.mergedFile)) {
      console.log(`${campaignRelative(run.runDir)}: done, skipping`);
      continue;
    }
    console.log(`\n=== ${campaignRelative(run.runDir)} (${run.set.join(" ") || "default settings"}) ===`);
    runNode(cliArgs, `Pipeline run ${run.date} ${run.label}`, childEnv);
  }

  // 3. Score each run, one process per run so each result gets its own judge cost.
  console.log("\n# 3/4 Scoring");
  for (const run of planned) {
    const keyFile = keyFiles.get(run.date);
    const outDir = suiteResultsDir(benchResultsDir(), run.date, suite.name);
    const resultFile = path.join(outDir, `${run.label}.json`);
    if (fs.existsSync(resultFile) && !opts.rescore && !force) {
      console.log(`${campaignRelative(resultFile)}: scored, skipping (--rescore to redo)`);
      continue;
    }
    if (dryRun) {
      console.log(`${campaignRelative(run.runDir)}: would score → ${campaignRelative(resultFile)}${noAi ? " (metrics only)" : " (1 judge call)"}`);
      continue;
    }
    if (!keyFile) throw new Error(`No answer key for ${run.date}`);
    runNode(
      [
        "bench/bench.ts", "score", run.runDir, "--label", run.label, "--key", keyFile, "--out-dir", outDir,
        ...(model ? ["--model", model] : []),
        ...(noAi ? ["--no-ai"] : []),
      ],
      `Scoring ${run.date} ${run.label}`,
    );
  }
  if (dryRun) return;

  console.log("\n# 4/4 Report");
  writeSuiteReports(suite, planned);
}

/**
 * Phase 4: per date, every run side by side, then averages per variant, written
 * to summary.md (gitignored). Reads only the result files, so `--report-only`
 * rebuilds it without the run folders or any AI call.
 */
function writeSuiteReports(suite: Suite, planned: PlannedRun[]) {
  for (const date of suite.dates) {
    const outDir = suiteResultsDir(benchResultsDir(), date, suite.name);
    const labels = new Set(planned.filter((r) => r.date === date).map((r) => r.label));
    const results = fs.existsSync(outDir) ? loadResults([outDir]).filter((r) => labels.has(r.label)) : [];
    if (results.length === 0) {
      console.log(`${date}: no scored runs in ${campaignRelative(outDir)}, no report`);
      continue;
    }
    const report = [
      `# Suite ${suite.name}: ${date}`,
      "",
      formatSuiteSummary(results),
      "",
      "# Every run",
      "",
      formatComparison(results),
    ].join("\n");
    fs.writeFileSync(path.join(outDir, "summary.md"), report + "\n");
    console.log(`\n${report}\n\nWrote ${campaignRelative(path.join(outDir, "summary.md"))}`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, opts } = parseArgs(rest);
  switch (command) {
    case "key": return cmdKey(positional, opts);
    case "score": return cmdScore(positional, opts);
    case "rescore": return cmdRescore(positional);
    case "suite": return cmdSuite(positional, opts);
    case "compare":
      if (positional.length === 0) throw new Error("compare needs result files or a results folder");
      console.log(formatComparison(loadResults(positional), { allFacts: Boolean(opts["all-facts"]) }));
      return;
    default:
      console.log(USAGE);
      if (command && command !== "help") process.exitCode = 1;
  }
}

const envFile = path.join(REPO_ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
