import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withAiPool as withAiPoolUnlogged, type AiPool } from "../lib/ai.js";
import { startPromptLog } from "../lib/ai/prompt-log.js";
import { aiBackend } from "../lib/ai.js";
import { formatUsageSummary, startUsageTracking, usageRequested, withUsagePhase } from "../lib/ai/usage.js";
import { applySettingOverride, formatSettings, settingsSummaryLine } from "../lib/config.ts";
import { campaignDir, campaignDirSource, campaignRelative, summariesRoot, transcriptsDir, vaultDataDir } from "../lib/paths.ts";

/**
 * Every command that runs AI goes through here: the first call empties the
 * prompt log (.ai-log/) so it holds only this run's calls. With --subdir the
 * log goes to the run folder's ai-log/ instead (unless AI_LOG_DIR is set), so
 * `bench score` finds the run's pipeline cost next to its merged.json.
 */
let promptLogDirOverride: string | undefined;
function withAiPool<T>(fn: (pool: AiPool) => Promise<T>): Promise<T> {
  startPromptLog(process.env.AI_LOG_DIR || promptLogDirOverride);
  return withAiPoolUnlogged(fn);
}
import {
  DATE_RE,
  PIPELINE_STEPS,
  PROCESS_STEPS,
  chunkPlan,
  chunkSizeMismatch,
  chunksNeedWork,
  formatSessionStatus,
  generateChunks,
  generateMerged,
  getSessionStatus,
  latestTranscriptDate,
  listDatedFolders,
  mergeNeedsWork,
  readChunkMeta,
  setSummariesSubdir,
  summariesDir,
  type PipelineStep,
} from "../lib/summarize.ts";
import { findDuplicateEntities, formatDedupReport, previewEntityTable, runInteractiveDedup } from "../lib/dedup-entities.ts";
import {
  backfillEntityTags,
  formatTagsBackfillReport,
  previewTagsEntityTable,
} from "../lib/tag-entities.ts";
import {
  generateVaultData,
  getVaultForcePreview,
  getVaultProgress,
  vaultNeedsWork,
} from "../lib/vault-data.ts";

const HELP = `
dnd-transcribe-summary

Local pipeline (Cursor agents; AI_CONCURRENCY at a time, default 4).
Data folders below live in the campaign folder (campaignDir in project.config.json):
  transcripts/YYYY-MM-DD/{recap.md,transcript.md}
    → chunks    summaries/YYYY-MM-DD/summary-N.json
    → merge     summaries/YYYY-MM-DD/merged.json
    → vault     vault-data/log/*.json + vault-data/{locations,npcs,...}/*.json

Website markdown is generated on CI (lib/generate-markdown.ts), not here.

Usage:
  npm start                         Show this help and session status
  npm start -- status [date]
  npm start -- <date>               Chunks + merge (skips completed steps)
  npm start -- process [date]       Same as above (date defaults to latest)
  npm start -- chunks|merge|vault [date]
  npm start -- vault [date]         Vault for one date, or every session that still needs it
  npm start -- vault <date> --force Redo vault for a date (replace entity logs; requires date)
  npm start -- dedup                Find likely duplicate vault entities (not part of process)
  npm start -- dedup --interactive  Confirm duplicates, then AI-merge approved groups
  npm start -- tags                 Assign closed-catalog tags to existing vault entities
  npm start -- config               Show every setting, its value, and where it came from

Options:
  --force            Redo selected steps even if output already exists
                     (vault: re-read merged.json, re-run AI, replace that date's
                     entity logs; delete entities that only had this date; requires a date)
  --from <step>      Start at chunks, merge, or vault (then continue)
  --only <step,...>  Run only these steps
  --with-vault       Include vault after merge (off by default)
  --dry-run          Print what would run, without calling the AI
  --interactive      For dedup: review each group and merge approved ones
  --subdir <name>    Write chunks + merge to summaries/<date>/<name>/ instead of
                     summaries/<date>/ (benchmark runs; logs to <name>/ai-log/).
                     Not allowed with vault.
  --set NAME=value   Override a setting for this run (repeatable), e.g. --set CHUNK_SIZE=300.
                     Settings also come from env vars / .env; see "npm start -- config"
  --usage            Print per-phase token usage at the end (same as AI_USAGE=1).
                     Usage is always tracked: per call in .ai-log/, chunks in chunks.json
  --help, -h         Show this help

Examples:
  npm start -- 2026-08-17 --dry-run
  npm start -- 2026-11-23 --force --set CHUNK_SIZE=2000 --usage
  npm start -- 2026-11-23 --subdir c200-r1 --set CHUNK_SIZE=200
  npm start -- 2026-08-17 --only merge
  npm start -- 2026-08-17 --with-vault
  npm start -- vault 2026-08-17
  npm start -- vault 2026-08-17 --force
  npm start -- 2026-08-17 --only chunks --force
  npm start -- dedup
  npm start -- dedup --dry-run
  npm start -- dedup --interactive
  npm start -- dedup --interactive --dry-run
  npm start -- tags
  npm start -- tags --dry-run
`.trim();

interface ParsedArgs {
  help: boolean;
  force: boolean;
  dryRun: boolean;
  withVault: boolean;
  interactive: boolean;
  usage: boolean;
  subdir?: string;
  command: string;
  date?: string;
  from?: PipelineStep;
  only?: PipelineStep[];
}

function isStep(value: string): value is PipelineStep {
  return (PIPELINE_STEPS as readonly string[]).includes(value);
}

function parseStepsList(value: string): PipelineStep[] {
  const steps = value.split(",").map((part) => part.trim()).filter(Boolean);
  for (const step of steps) {
    if (!isStep(step)) {
      throw new Error(`Unknown step "${step}". Use: ${PIPELINE_STEPS.join(", ")}`);
    }
  }
  return steps as PipelineStep[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Set<string>();
  const options: Record<string, string> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      flags.add("help");
    } else if (arg === "--force") {
      flags.add("force");
    } else if (arg === "--dry-run") {
      flags.add("dry-run");
    } else if (arg === "--interactive") {
      flags.add("interactive");
    } else if (arg === "--with-vault") {
      flags.add("with-vault");
    } else if (arg === "--usage") {
      flags.add("usage");
    } else if (arg === "--set") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) {
        throw new Error("--set requires NAME=value");
      }
      applySettingOverride(value);
    } else if (arg.startsWith("--set=")) {
      applySettingOverride(arg.slice("--set=".length));
    } else if (arg === "--subdir") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) {
        throw new Error("--subdir requires a folder name");
      }
      options.subdir = value;
    } else if (arg.startsWith("--subdir=")) {
      options.subdir = arg.slice("--subdir=".length);
    } else if (arg === "--from" || arg === "--only") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) {
        throw new Error(`${arg} requires a value`);
      }
      options[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const commands = new Set([
    "process",
    "chunks",
    "merge",
    "vault",
    "dedup",
    "tags",
    "status",
    "config",
    "help",
  ]);

  let command = "help";
  let date: string | undefined;
  if (positional.length === 0) {
    command = "help";
  } else if (DATE_RE.test(positional[0]) || positional[0] === "latest") {
    command = "process";
    date = positional[0];
    if (positional[1]) {
      throw new Error(`Unexpected argument: ${positional[1]}`);
    }
  } else if (commands.has(positional[0])) {
    command = positional[0];
    date = positional[1];
    if (positional[2]) {
      throw new Error(`Unexpected argument: ${positional[2]}`);
    }
  } else {
    throw new Error(`Unknown command: ${positional[0]}`);
  }

  const from = options.from ? parseStepsList(options.from)[0] : undefined;
  const only = options.only ? parseStepsList(options.only) : undefined;
  if (from && only) {
    throw new Error("Use either --from or --only, not both");
  }
  if ((from || only) && command !== "process" && command !== "help") {
    throw new Error("--from / --only only apply to process");
  }
  const subdir = options.subdir;
  if (subdir !== undefined) {
    const usesVault =
      command === "vault" || flags.has("with-vault") || from === "vault" || (only?.includes("vault") ?? false);
    if (usesVault) {
      throw new Error("--subdir runs are for benchmarking and cannot feed the vault (drop vault / --with-vault)");
    }
    if (!["process", "chunks", "merge", "status"].includes(command)) {
      throw new Error(`--subdir does not apply to ${command}`);
    }
    setSummariesSubdir(subdir);
  }

  return {
    help: flags.has("help") || command === "help",
    force: flags.has("force"),
    dryRun: flags.has("dry-run"),
    withVault: flags.has("with-vault"),
    interactive: flags.has("interactive"),
    usage: flags.has("usage"),
    subdir,
    command,
    date,
    from,
    only,
  };
}

function resolveDate(input: string | undefined, required: boolean): string | undefined {
  if (input && input !== "latest") {
    if (!DATE_RE.test(input)) {
      throw new Error(`Date must be YYYY-MM-DD (got "${input}")`);
    }
    return input;
  }
  const latest = latestTranscriptDate();
  if (!latest && required) {
    throw new Error(
      'No transcripts/YYYY-MM-DD folders found. Add recap.md and transcript.md under transcripts/<date>/ first.',
    );
  }
  return latest;
}

function stepsForProcess(args: ParsedArgs): PipelineStep[] {
  if (args.only) return args.only;
  const steps: PipelineStep[] = args.withVault
    ? [...PIPELINE_STEPS]
    : [...PROCESS_STEPS];
  if (args.from === "vault") return ["vault"];
  if (args.from) {
    const start = steps.indexOf(args.from);
    if (start === -1) {
      throw new Error(`Unknown step "${args.from}". Use: ${PIPELINE_STEPS.join(", ")}`);
    }
    return steps.slice(start);
  }
  return steps;
}

async function stepNeedsWork(
  step: PipelineStep,
  date: string,
  force: boolean,
): Promise<boolean> {
  if (step === "chunks") return chunksNeedWork(date, force);
  if (step === "merge") return mergeNeedsWork(date, force);
  return vaultNeedsWork(date, { force });
}

async function printStatus(date?: string): Promise<void> {
  const dates = date
    ? [date]
    : [...new Set([...listDatedFolders(transcriptsDir()), ...listDatedFolders(summariesRoot())])].sort();

  if (dates.length === 0) {
    console.log("No sessions found in transcripts/ or summaries/.");
    return;
  }

  console.log("Sessions:");
  for (const sessionDate of dates) {
    const status = getSessionStatus(sessionDate);
    let line = `  ${formatSessionStatus(status)}`;
    if (status.mergedJson) {
      const progress = await getVaultProgress(sessionDate);
      if (progress.entityTotal > 0) {
        line += `  entities ${progress.entityProcessed}/${progress.entityTotal}`;
      }
    }
    console.log(line);
  }
}

async function describeStep(
  step: PipelineStep,
  date: string,
  force = false,
  chunksRunFirst = false,
): Promise<string> {
  if (step === "chunks") {
    const plan = chunkPlan(date);
    if (!plan) return step;
    return `${step} (CHUNK_SIZE=${plan.chunkSize}: ${plan.messageCount} messages → ${plan.chunkCount} chunk${plan.chunkCount === 1 ? "" : "s"})`;
  }
  if (step === "merge") {
    // When chunks run first in this command, the new plan decides the count.
    const count = chunksRunFirst
      ? chunkPlan(date)?.chunkCount
      : (readChunkMeta(date)?.chunkCount ?? chunkPlan(date)?.chunkCount);
    return count === 1 ? `${step} (1 chunk: no AI)` : step;
  }
  if (step === "vault") {
    if (force) {
      const preview = await getVaultForcePreview(date);
      const progress = await getVaultProgress(date);
      const parts = [
        `replace ${preview.entityLogsToReplace} entity log${preview.entityLogsToReplace === 1 ? "" : "s"}`,
        `delete ${preview.entitiesToDelete} entit${preview.entitiesToDelete === 1 ? "y" : "ies"}`,
        preview.hasSessionLog ? "rewrite session log" : "write session log",
        `${progress.entityTotal} from merged.json`,
      ];
      return `${step} --force (${parts.join(", ")})`;
    }
    const progress = await getVaultProgress(date);
    const remaining = Math.max(0, progress.entityTotal - progress.entityProcessed);
    const log = progress.hasSessionLog ? "session log exists" : "no session log";
    return `${step} (${remaining} entit${remaining === 1 ? "y" : "ies"} to write, ${log})`;
  }
  return step;
}

async function runSelectedSteps(
  date: string,
  steps: PipelineStep[],
  force: boolean,
  dryRun = false,
): Promise<void> {
  const needed: PipelineStep[] = [];
  for (const step of steps) {
    if (await stepNeedsWork(step, date, force)) {
      needed.push(step);
    } else {
      const mismatch = step === "chunks" ? chunkSizeMismatch(date) : null;
      const madeWith = mismatch
        ? ` (made with ${mismatch.was === "legacy" ? "the legacy chunker" : `CHUNK_SIZE=${mismatch.was}`}, now ${mismatch.now}; --force to regenerate)`
        : "";
      console.log(`[${step}] already complete, skipping${madeWith}`);
    }
  }

  if (needed.length === 0) {
    console.log(`Nothing to do for ${date}. Use --force to redo a step.`);
    return;
  }

  const described: string[] = [];
  for (const step of needed) {
    described.push(await describeStep(step, date, force, needed.includes("chunks")));
  }
  console.log(`${dryRun ? "Would run" : "Running"}: ${described.join(" → ")}`);
  if (dryRun) return;

  await withAiPool(async (pool) => {
    for (const step of needed) {
      await withUsagePhase(step, async () => {
        if (step === "chunks") await generateChunks(pool, date, { force });
        else if (step === "merge") await generateMerged(pool, date, { force });
        else await generateVaultData(pool, summariesRoot(), vaultDataDir(), { date, force });
      });
    }
  });
}

async function main(): Promise<void> {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(`\n${HELP}`);
    process.exitCode = 1;
    return;
  }

  startUsageTracking();
  if (args.usage) process.env.AI_USAGE = "1";

  if (args.help) {
    console.log(HELP);
    console.log("");
    await printStatus();
    return;
  }

  if (args.command === "config") {
    console.log(`Campaign folder: ${campaignDir()} (${campaignDirSource()})\n`);
    console.log("Settings (--set NAME=value > env / .env > default):");
    console.log(formatSettings());
    return;
  }

  if (args.command === "status") {
    const date = args.date ? resolveDate(args.date, true) : undefined;
    await printStatus(date);
    return;
  }

  if (args.command === "dedup") {
    if (args.date) {
      throw new Error("dedup does not take a session date");
    }
    if (args.interactive) {
      await withUsagePhase("dedup", () => runInteractiveDedup({ dryRun: args.dryRun }));
      return;
    }
    if (args.dryRun) {
      console.log(await previewEntityTable());
      return;
    }
    await withAiPool(async (pool) => {
      const result = await withUsagePhase("dedup", () =>
        pool.run((ai) => findDuplicateEntities(ai)),
      );
      console.log(formatDedupReport(result));
    });
    return;
  }

  if (args.command === "tags") {
    if (args.date) {
      throw new Error("tags does not take a session date");
    }
    if (args.dryRun) {
      console.log(await previewTagsEntityTable());
      return;
    }
    await withAiPool(async (pool) => {
      const result = await withUsagePhase("tags", () =>
        pool.run((ai) => backfillEntityTags(ai)),
      );
      console.log(formatTagsBackfillReport(result));
    });
    return;
  }

  if (args.command === "vault" && !args.date) {
    if (args.force) {
      throw new Error(
        "vault --force requires a session date, e.g. vault 2026-08-17 --force",
      );
    }
    const dates = listDatedFolders(summariesRoot());
    const needed: string[] = [];
    for (const sessionDate of dates) {
      if (await vaultNeedsWork(sessionDate, { force: false })) {
        needed.push(sessionDate);
      }
    }
    if (needed.length === 0) {
      console.log(
        "All vault sessions are up to date. Use vault <date> --force to redo a session.",
      );
      return;
    }
    console.log(`Vault work needed for: ${needed.join(", ")}`);
    if (args.dryRun) return;
    await withAiPool(async (pool) => {
      await withUsagePhase("vault", () =>
        generateVaultData(pool, summariesRoot(), vaultDataDir(), {}),
      );
    });
    return;
  }

  const date = resolveDate(args.date, true);
  if (!date) {
    throw new Error("A session date is required");
  }

  if (args.date !== date) {
    console.log(`Using session ${date}`);
  }
  if (args.subdir) {
    promptLogDirOverride = path.join(summariesDir(date), "ai-log");
    console.log(`Writing to ${campaignRelative(summariesDir(date))}/`);
  }

  const steps: PipelineStep[] =
    args.command === "process" ? stepsForProcess(args) : [args.command as PipelineStep];

  await runSelectedSteps(date, steps, args.force, args.dryRun);
}

/** Print an error, including every error inside an AggregateError. */
function printError(error: unknown, indent = ""): void {
  if (error instanceof AggregateError) {
    console.error(`${indent}${error.message}:`);
    error.errors.forEach((inner, i) => {
      console.error(`${indent}  [${i + 1}]`);
      printError(inner, `${indent}    `);
    });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.split("\n").map((line) => indent + line).join("\n"));
}

/**
 * Load the repo's .env. Variables already set in the shell win over the file.
 * Every setting (AI_BACKEND, AI_CONCURRENCY, ...) is read when it is used, not
 * at import time, so loading here is early enough.
 */
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

try {
  await main();
} catch (error) {
  printError(error);
  process.exitCode = 1;
} finally {
  printUsage();
}

/** Per-phase token totals, when AI_USAGE / --usage is on and any AI call ran. */
function printUsage(): void {
  if (!usageRequested()) return;
  const table = formatUsageSummary();
  if (!table) return;
  const backend = aiBackend();
  const model = backend === "cursor" ? "" : `  model=${process.env.CLAUDE_MODEL || "(backend default)"}`;
  console.log(
    `\nAI usage (context = all input tokens read; call time = summed per call; wall = elapsed)` +
      `\nSettings: ${settingsSummaryLine()}  (* = not default)  backend=${backend}${model}\n${table}`,
  );
}
