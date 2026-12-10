/**
 * Benchmark suites: run the pipeline several times per variant (e.g. CHUNK_SIZE
 * 100 vs 200, twice each), score every run, and compare the variants.
 *
 * A suite is a JSON file, usually bench/suites/<name>.json:
 *
 *   {
 *     "dates": ["2026-11-30"],
 *     "repeat": 2,
 *     "runs": [
 *       { "name": "c100", "set": { "CHUNK_SIZE": 100 } },
 *       { "name": "c200", "set": { "CHUNK_SIZE": 200 }, "repeat": 3 }
 *     ],
 *     "judgeModel": "optional model id for the judge"
 *   }
 *
 * Each run repeat writes to summaries/<date>/<run>-r<i>/ (via `--subdir`) and
 * is scored to bench/results/<date>/<suite>/<run>-r<i>.json. This module only
 * plans and reports; bench.ts runs the processes.
 */
import fs from "node:fs";
import path from "node:path";
import { applySettingOverride, clearSettingOverrides } from "../../lib/config.ts";
import { summariesRoot } from "../../lib/paths.ts";
import { checkSubdirName } from "../../lib/summarize.ts";
import type { BenchResult, FactStatus } from "./types.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface SuiteRun {
  /** Variant name; run folders and labels are `<name>-r<i>`. */
  name: string;
  /** Settings for this variant, passed to the pipeline as `--set NAME=value`. */
  set: Record<string, string>;
  /** Repeats for this variant (defaults to the suite's `repeat`). */
  repeat: number;
}

export interface Suite {
  /** File name without .json; results go to bench/results/<date>/<name>/. */
  name: string;
  file: string;
  dates: string[];
  runs: SuiteRun[];
  judgeModel?: string;
}

/** One pipeline run of the suite. Paths are relative to the repo root. */
export interface PlannedRun {
  date: string;
  run: string;
  repeat: number;
  /** `<run>-r<repeat>`: the result label and the --subdir name. */
  label: string;
  runDir: string;
  mergedFile: string;
  /** `NAME=value` strings for `--set`. */
  set: string[];
}

const positiveInt = (value: unknown) => Number.isInteger(value) && (value as number) >= 1;

/** Validate a parsed suite config. Returns the problems; empty means valid. */
export function suiteProblems(raw: unknown): string[] {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["suite must be a JSON object"];
  const s = raw as Record<string, unknown>;
  const known = new Set(["dates", "repeat", "runs", "judgeModel", "description"]);
  for (const k of Object.keys(s)) if (!known.has(k)) problems.push(`unknown field "${k}"`);

  if (!Array.isArray(s.dates) || s.dates.length === 0) problems.push("dates must be a non-empty array of YYYY-MM-DD");
  else for (const d of s.dates) if (typeof d !== "string" || !DATE_RE.test(d)) problems.push(`bad date ${JSON.stringify(d)}`);

  if (s.repeat !== undefined && !positiveInt(s.repeat)) problems.push("repeat must be a positive integer");
  if (s.judgeModel !== undefined && typeof s.judgeModel !== "string") problems.push("judgeModel must be a string");

  if (!Array.isArray(s.runs) || s.runs.length === 0) {
    problems.push("runs must be a non-empty array");
    return problems;
  }
  const names = new Set<string>();
  s.runs.forEach((run: unknown, i: number) => {
    const where = `runs[${i}]`;
    if (!run || typeof run !== "object") return problems.push(`${where} must be an object`);
    const r = run as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!["name", "set", "repeat"].includes(k)) problems.push(`${where}: unknown field "${k}"`);
    if (typeof r.name !== "string") problems.push(`${where}: name must be a string`);
    else {
      try {
        checkSubdirName(r.name, `${where}.name`);
      } catch (error) {
        problems.push((error as Error).message);
      }
      if (/-r\d+$/.test(r.name)) problems.push(`${where}: name "${r.name}" must not end in -r<number> (repeats add that)`);
      if (names.has(r.name)) problems.push(`${where}: duplicate name "${r.name}"`);
      names.add(r.name);
    }
    if (r.repeat !== undefined && !positiveInt(r.repeat)) problems.push(`${where}: repeat must be a positive integer`);
    if (r.set !== undefined) {
      if (!r.set || typeof r.set !== "object" || Array.isArray(r.set)) problems.push(`${where}: set must be an object`);
      else {
        for (const [k, v] of Object.entries(r.set)) {
          if (typeof v !== "string" && typeof v !== "number") {
            problems.push(`${where}: set.${k} must be a string or number`);
            continue;
          }
          // Same check as `--set` on the CLI, so a typo fails before any AI call.
          try {
            applySettingOverride(`${k}=${v}`);
          } catch (error) {
            problems.push(`${where}: ${(error as Error).message}`);
          } finally {
            clearSettingOverrides();
          }
        }
      }
    }
  });
  return problems;
}

export function parseSuite(raw: unknown, file: string): Suite {
  const problems = suiteProblems(raw);
  if (problems.length) throw new Error(`${file} is not a valid suite:\n- ${problems.join("\n- ")}`);
  const s = raw as { dates: string[]; repeat?: number; runs: { name: string; set?: Record<string, string | number>; repeat?: number }[]; judgeModel?: string };
  const name = path.basename(file).replace(/\.json$/, "");
  checkSubdirName(name, "suite file name");
  return {
    name,
    file,
    dates: s.dates,
    judgeModel: s.judgeModel,
    runs: s.runs.map((r) => ({
      name: r.name,
      set: Object.fromEntries(Object.entries(r.set ?? {}).map(([k, v]) => [k, String(v)])),
      repeat: r.repeat ?? s.repeat ?? 1,
    })),
  };
}

export function loadSuite(file: string): Suite {
  if (!fs.existsSync(file)) throw new Error(`No suite file at ${file}`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return parseSuite(raw, file);
}

/** Every pipeline run in the suite, in run order: date, then variant, then repeat. */
export function expandRuns(suite: Suite): PlannedRun[] {
  const planned: PlannedRun[] = [];
  for (const date of suite.dates) {
    for (const run of suite.runs) {
      for (let i = 1; i <= run.repeat; i++) {
        const label = `${run.name}-r${i}`;
        const runDir = path.join(summariesRoot(), date, label);
        planned.push({
          date,
          run: run.name,
          repeat: i,
          label,
          runDir,
          mergedFile: path.join(runDir, "merged.json"),
          set: Object.entries(run.set).map(([k, v]) => `${k}=${v}`),
        });
      }
    }
  }
  return planned;
}

/** bench/results/<date>/<suite>/ under `resultsRoot`. */
export function suiteResultsDir(resultsRoot: string, date: string, suiteName: string): string {
  return path.join(resultsRoot, date, suiteName);
}

/** Variant name of a result label: `c100-r2` → `c100`. */
export function variantOf(label: string): string {
  return label.replace(/-r\d+$/, "");
}

/** Results grouped by variant, in first-seen order. */
export function groupResults(results: BenchResult[]): Map<string, BenchResult[]> {
  const groups = new Map<string, BenchResult[]>();
  for (const r of results) {
    const v = variantOf(r.label);
    groups.set(v, [...(groups.get(v) ?? []), r]);
  }
  return groups;
}

export interface Spread {
  mean: number;
  min: number;
  max: number;
  n: number;
}

export function spread(values: number[]): Spread | undefined {
  if (values.length === 0) return undefined;
  const sum = values.reduce((a, b) => a + b, 0);
  return { mean: sum / values.length, min: Math.min(...values), max: Math.max(...values), n: values.length };
}

function fmtSpread(s: Spread | undefined, digits = 1, prefix = ""): string {
  if (!s) return "-";
  const f = (x: number) => `${prefix}${x.toFixed(digits)}`;
  return s.n === 1 || s.min === s.max ? f(s.mean) : `${f(s.mean)} (${f(s.min)}–${f(s.max)})`;
}

function table(header: string[], rows: string[][]): string {
  const cells = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => `| ${r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join(" | ")} |`;
  return [line(header), `|${widths.map((w, i) => (i === 0 ? "-".repeat(w + 2) : "-".repeat(w + 1) + ":")).join("|")}|`, ...rows.map(line)].join("\n");
}

const pipelineCost = (r: BenchResult) =>
  r.pipelineUsage ? Object.values(r.pipelineUsage).reduce((n, u) => n + u.costUsd, 0) : undefined;

/**
 * Per-variant averages over repeats, and which key facts each variant gets
 * right how often. Complements formatComparison, which shows every run.
 */
export function formatSuiteSummary(results: BenchResult[]): string {
  if (results.length === 0) return "No results found.";
  const groups = groupResults(results);
  const variants = [...groups.keys()];
  const out: string[] = [];

  const part = (k: "coverage" | "accuracy" | "questions" | "cleanliness") => (rs: BenchResult[]) =>
    spread(rs.filter((r) => r.score[k].max > 0).map((r) => r.score[k].points));
  const num = (f: (r: BenchResult) => number | undefined) => (rs: BenchResult[]) =>
    spread(rs.map(f).filter((x): x is number => x !== undefined));

  const rows: [string, (rs: BenchResult[]) => Spread | undefined, number, string][] = [
    ["Total", num((r) => r.score.total), 1, ""],
    ["Coverage", part("coverage"), 1, ""],
    ["Accuracy", part("accuracy"), 1, ""],
    ["Open questions", part("questions"), 1, ""],
    ["Cleanliness", part("cleanliness"), 1, ""],
    ["Plot bullets", num((r) => r.metrics.counts.plotBullets), 0, ""],
    ["Entities", num((r) => r.metrics.counts.entities), 0, ""],
    ["Chunks", num((r) => r.metrics.chunks?.count), 0, ""],
    ["Pipeline cost", num(pipelineCost), 2, "$"],
    ["Judge cost", num((r) => r.benchUsage?.costUsd), 2, "$"],
  ];
  const maxes = new Set(results.map((r) => r.score.max));
  out.push(`## Per-variant averages: mean (min–max) over repeats${maxes.size === 1 ? `, total out of ${[...maxes][0]}` : ""}\n`);
  out.push(table(
    ["", ...variants.map((v) => `${v} ×${groups.get(v)!.length}`)],
    rows.map(([name, f, digits, prefix]) => [name, ...variants.map((v) => fmtSpread(f(groups.get(v)!), digits, prefix))]),
  ));

  // Fact stability: how many repeats of each variant got each fact right.
  const judged = results.filter((r) => r.judge.ran);
  if (judged.length > 0) {
    const ids: string[] = [];
    for (const r of judged) for (const f of r.facts) if (!ids.includes(f.id)) ids.push(f.id);
    const credit: Record<FactStatus, number> = { correct: 1, partial: 0.5, wrong: 0, missing: 0 };
    const cell = (v: string, id: string) => {
      const rs = groups.get(v)!.filter((r) => r.judge.ran);
      if (rs.length === 0) return { text: "-", share: NaN };
      const got = rs.reduce((n, r) => n + credit[r.facts.find((f) => f.id === id)?.scoredStatus ?? "missing"], 0);
      return { text: `${got}/${rs.length}`, share: got / rs.length };
    };
    const factRows = ids
      .map((id) => {
        const weight = judged.flatMap((r) => r.facts).find((f) => f.id === id)?.weight ?? "";
        const cells = variants.map((v) => cell(v, id));
        return { id, weight, cells };
      })
      .filter((row) => {
        const shares = row.cells.map((c) => c.share).filter((x) => !Number.isNaN(x));
        // Show facts whose credit differs between variants or is not stable within one.
        return new Set(shares).size > 1 || shares.some((x) => x > 0 && x < 1);
      });
    out.push(`\n## Fact stability: credit per variant (correct 1, partial ½), shown where variants differ or repeats disagree\n`);
    out.push(factRows.length
      ? table(["Fact", ...variants], factRows.map((r) => [`${r.id} (w${r.weight})`, ...r.cells.map((c) => c.text)]))
      : "Every variant got every fact the same way in every repeat.");
  }
  return out.join("\n");
}
