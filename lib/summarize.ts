import fs from "fs";
import path from "path";
import type { AiPool } from "./ai.js";
import { noteUsagePhase, phaseUsageRecord, type UsageRecord } from "./ai/usage.js";
import { checkChunkSummary } from "./chunk-summary.ts";
import { setting } from "./config.ts";
import { summariesRoot, transcriptsDir, vaultDataDir } from "./paths.ts";
import { renderPrompt } from "./prompts.ts";
import { generateSessionData, mergeSessionData, mergeSingleSummary } from "./session-data-gen.ts";
import {
  generateTranscriptChunks,
  loadTranscript,
  splitEvenly,
  transcriptMessages,
} from "./transcript.js";
import { ENTITY_TYPE_FOLDER_NAMES } from "./vault-data.ts";

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PROCESS_STEPS = ["chunks", "merge"] as const;
export const PIPELINE_STEPS = [...PROCESS_STEPS, "vault"] as const;
export type PipelineStep = (typeof PIPELINE_STEPS)[number];

const SUBDIR_RE = /^[A-Za-z0-9._-]+$/;

/** Throw unless `name` is a safe single folder name (letters, digits, `.`, `_`, `-`). */
export function checkSubdirName(name: string, what = "subdir"): void {
  if (!SUBDIR_RE.test(name) || name === "." || name === "..") {
    throw new Error(`${what} must be a folder name of letters, digits, ".", "_" or "-" (got "${name}")`);
  }
}

/**
 * Optional run folder inside summaries/<date>/ (set by `--subdir`). Chunk
 * summaries, chunks.json and merged.json then go to summaries/<date>/<subdir>/,
 * so benchmark runs never overwrite the session's real summaries.
 */
let summariesSubdirName: string | undefined;

export function setSummariesSubdir(name: string | undefined): void {
  if (name !== undefined) checkSubdirName(name);
  summariesSubdirName = name;
}

export function summariesSubdir(): string | undefined {
  return summariesSubdirName;
}

export function summariesDir(date: string): string {
  return summariesSubdirName
    ? path.join(summariesRoot(), date, summariesSubdirName)
    : path.join(summariesRoot(), date);
}

export function mergedJsonPath(date: string): string {
  return path.join(summariesDir(date), "merged.json");
}

export function summaryChunkPath(date: string, index: number): string {
  return path.join(summariesDir(date), `summary-${index}.json`);
}

export function transcriptDir(date: string): string {
  return path.join(transcriptsDir(), date);
}

export function recapMarkdownPath(date: string): string {
  return path.join(transcriptDir(date), "recap.md");
}

export function transcriptMarkdownPath(date: string): string {
  return path.join(transcriptDir(date), "transcript.md");
}

export function isSessionDate(name: string): boolean {
  return DATE_RE.test(name);
}

export function listDatedFolders(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isSessionDate(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function latestTranscriptDate(): string | undefined {
  const dates = listDatedFolders(transcriptsDir());
  return dates.at(-1);
}

export function ensureSummariesFolder(date: string): void {
  fs.mkdirSync(summariesDir(date), { recursive: true });
}

export function ensureTranscripts(date: string): void {
  const transcriptPath = transcriptMarkdownPath(date);
  if (!fs.existsSync(transcriptPath)) {
    throw new Error(
      `Missing transcript file for ${date}:\n  ${transcriptPath}\n\nAdd transcript.md under transcripts/${date}/ first.`,
    );
  }
}

function existingChunkFiles(date: string): string[] {
  const dir = summariesDir(date);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^summary-\d+\.json$/.test(name));
}

function countExistingChunks(date: string): number {
  return existingChunkFiles(date).length;
}

/**
 * How a session's chunk summaries were made, saved as summaries/<date>/chunks.json
 * when the chunks step starts. Sessions summarized before this file existed
 * have none ("legacy": old chunker, 101 messages per chunk, final partial chunk dropped).
 */
export interface ChunkMeta {
  chunkSize: number;
  chunkCount: number;
  messageCount: number;
  /** AI usage of the chunk calls, summed over resumed runs. */
  usage?: UsageRecord;
}

export function chunkMetaPath(date: string): string {
  return path.join(summariesDir(date), "chunks.json");
}

export function readChunkMeta(date: string): ChunkMeta | undefined {
  const metaPath = chunkMetaPath(date);
  if (!fs.existsSync(metaPath)) return undefined;
  return JSON.parse(fs.readFileSync(metaPath, "utf8")) as ChunkMeta;
}

/** Chunks the current CHUNK_SIZE gives for this session's transcript. */
export function chunkPlan(date: string): ChunkMeta | null {
  const transcriptPath = transcriptMarkdownPath(date);
  if (!fs.existsSync(transcriptPath)) return null;
  const chunkSize = setting("chunkSize");
  const messageCount = transcriptMessages(fs.readFileSync(transcriptPath, "utf8")).length;
  return { chunkSize, chunkCount: Math.ceil(messageCount / chunkSize), messageCount };
}

/**
 * Existing summaries made at a different chunk size than the current setting,
 * or by the legacy chunker. These count as complete; --force regenerates them.
 */
export function chunkSizeMismatch(date: string): { was: number | "legacy"; now: number } | null {
  if (countExistingChunks(date) === 0) return null;
  const meta = readChunkMeta(date);
  const now = setting("chunkSize");
  if (!meta) return { was: "legacy", now };
  return meta.chunkSize === now ? null : { was: meta.chunkSize, now };
}

export interface SessionStatus {
  date: string;
  recapMd: boolean;
  transcriptMd: boolean;
  chunksDone: number;
  chunksExpected: number | null;
  /** Chunk size the summaries were made with, when it differs from the current one. */
  chunksMadeWith?: number | "legacy";
  mergedJson: boolean;
  vaultLog: boolean;
}

export function getSessionStatus(date: string): SessionStatus {
  const mismatch = chunkSizeMismatch(date);
  const meta = readChunkMeta(date);
  return {
    date,
    recapMd: fs.existsSync(recapMarkdownPath(date)),
    transcriptMd: fs.existsSync(transcriptMarkdownPath(date)),
    chunksDone: countExistingChunks(date),
    // Summaries made at another size are complete at their own count.
    chunksExpected: mismatch
      ? (meta?.chunkCount ?? countExistingChunks(date))
      : (chunkPlan(date)?.chunkCount ?? null),
    chunksMadeWith: mismatch?.was,
    mergedJson: fs.existsSync(mergedJsonPath(date)),
    vaultLog: fs.existsSync(path.join(vaultDataDir(), "log", `${date}.json`)),
  };
}

export function formatSessionStatus(status: SessionStatus): string {
  const chunkPart =
    status.chunksExpected == null
      ? `${status.chunksDone}/?`
      : `${status.chunksDone}/${status.chunksExpected}`;
  const chunks =
    status.chunksExpected != null &&
    status.chunksDone >= status.chunksExpected &&
    status.chunksExpected > 0
      ? `✓ ${chunkPart}`
      : chunkPart;
  const madeWith =
    status.chunksMadeWith === undefined
      ? ""
      : status.chunksMadeWith === "legacy"
        ? " (legacy chunker)"
        : ` (size ${status.chunksMadeWith})`;
  const merge = status.mergedJson ? "✓" : "✗";
  const vault = status.vaultLog ? "✓" : "✗";
  const inputs =
    status.recapMd && status.transcriptMd
      ? ""
      : `  (missing ${[
          !status.recapMd ? "recap.md" : null,
          !status.transcriptMd ? "transcript.md" : null,
        ]
          .filter(Boolean)
          .join(", ")})`;
  return `${status.date}  chunks ${chunks}${madeWith}  merge ${merge}  vault ${vault}${inputs}`;
}

function buildExistingEntitiesTable(): string {
  const rows: string[] = [];
  for (const folder of ENTITY_TYPE_FOLDER_NAMES) {
    const typeDir = path.join(vaultDataDir(), folder);
    if (!fs.existsSync(typeDir)) continue;
    for (const filename of fs.readdirSync(typeDir)) {
      if (!filename.endsWith(".json")) continue;
      const entity = JSON.parse(
        fs.readFileSync(path.join(typeDir, filename), "utf8"),
      ) as { name?: string; type?: string; slug?: string; aliases?: string[] };
      // Aliases let the model match a title or nickname to the entity it belongs to.
      const aliases = (entity.aliases ?? []).join("; ");
      rows.push(
        `| ${entity.name ?? filename} | ${aliases} | ${entity.type ?? ""} | ${entity.slug ?? ""} |`,
      );
    }
  }
  return ["| Name | Aliases | Type | Slug |", "|------|---------|------|------|", ...rows].join("\n");
}

/** How the chunk prompt describes chunk `index` of `count`. */
export function chunkPosition(index: number, count: number): string {
  if (count === 1) return "the full transcript";
  return index === 0 ? "the first sub- section" : "a sub- section";
}

/** Prompt for one chunk summary (prompts/summarize/chunk-summary.prompt.toml). */
export function chunkSummaryPrompt(
  index: number,
  count: number,
  existingEntitiesTable: string,
  transcriptChunk: string,
): string {
  return renderPrompt("summarize/chunk-summary", {
    chunkPosition: chunkPosition(index, count),
    existingEntitiesTable,
    transcriptChunk,
  });
}

export function chunksNeedWork(date: string, force: boolean): boolean {
  if (force) return true;
  // Made at another size (or by the legacy chunker): complete until --force.
  if (chunkSizeMismatch(date)) return false;
  const plan = chunkPlan(date);
  if (plan == null) return true;
  return countExistingChunks(date) < plan.chunkCount;
}

export function mergeNeedsWork(date: string, force: boolean): boolean {
  return force || !fs.existsSync(mergedJsonPath(date));
}

/** Delete a session's chunk summaries and everything derived from them. */
function clearChunkOutputs(date: string): void {
  const dir = summariesDir(date);
  const removed: string[] = [];
  for (const name of [...existingChunkFiles(date), "shape-retries.json", "chunks.json", "merged.json"]) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed.push(name);
    }
  }
  if (removed.length > 0) {
    console.log(`[chunks] Removed ${removed.length} old file(s) from ${dir} (chunk summaries, merged.json)`);
  }
}

const SHAPE_ATTEMPTS = 3;

export interface ChunkShapeRetry {
  file: string;
  attempts: number;
  recovered: boolean;
  problems: string[];
}

function shapeRetryLogPath(date: string): string {
  return path.join(summariesDir(date), "shape-retries.json");
}

function recordShapeRetries(date: string, retried: ChunkShapeRetry[]): void {
  const logPath = shapeRetryLogPath(date);
  if (retried.length === 0) {
    if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
    console.log("[chunks] Shape check: no retries");
    return;
  }
  fs.writeFileSync(logPath, `${JSON.stringify({ date, retried }, null, 2)}\n`);
  const recovered = retried.filter((entry) => entry.recovered).length;
  const failed = retried.length - recovered;
  console.warn(
    `[chunks] Shape check: ${recovered} retried and recovered, ${failed} still invalid. See ${logPath}`,
  );
}

/** Follow-up when a chunk summary fails the shape check (prompts/summarize/shape-retry.prompt.toml). */
export function shapeRetryPrompt(problems: string[]): string {
  return renderPrompt("summarize/shape-retry", { problems: problems.join("; ") });
}

export async function generateChunks(
  pool: AiPool,
  date: string,
  options: { force?: boolean } = {},
): Promise<"wrote" | "skipped"> {
  ensureTranscripts(date);
  ensureSummariesFolder(date);

  const recapPath = recapMarkdownPath(date);
  if (!fs.existsSync(recapPath)) {
    console.warn(`[chunks] Warning: ${recapPath} is missing, skipping recap input`);
  }

  const mismatch = chunkSizeMismatch(date);
  if (mismatch && !options.force) {
    console.log(
      `[chunks] ${date} was summarized with ${mismatch.was === "legacy" ? "the legacy chunker" : `CHUNK_SIZE=${mismatch.was}`} (now ${mismatch.now}); use --force to regenerate`,
    );
    return "skipped";
  }

  const existingEntitiesTable = buildExistingEntitiesTable();
  const { transcript } = await loadTranscript(date);
  const chunkSize = setting("chunkSize");
  const messageCount = transcriptMessages(transcript).length;
  const expected = splitEvenly(transcriptMessages(transcript), chunkSize).length;

  // A fresh run replaces every chunk, so drop files a different split left behind.
  const previousMeta = readChunkMeta(date);
  const fresh = options.force || !previousMeta;
  if (fresh) clearChunkOutputs(date);
  const meta: ChunkMeta = { chunkSize, chunkCount: expected, messageCount };
  const previousUsage = fresh ? undefined : previousMeta?.usage;
  if (previousUsage) meta.usage = previousUsage;
  const writeMeta = () =>
    fs.writeFileSync(chunkMetaPath(date), `${JSON.stringify(meta, null, 2)}\n`);
  writeMeta();
  console.log(
    `[chunks] CHUNK_SIZE=${chunkSize}: ${messageCount} messages → ${expected} chunk${expected === 1 ? "" : "s"}`,
  );
  noteUsagePhase(
    "chunks",
    `${date}: CHUNK_SIZE=${chunkSize}, ${messageCount} messages → ${expected} chunk${expected === 1 ? "" : "s"}`,
  );

  let skipped = 0;
  let index = 0;
  const pending: { index: number; fileName: string; chunk: string }[] = [];

  for (const chunk of generateTranscriptChunks(transcript, chunkSize)) {
    const fileName = summaryChunkPath(date, index);
    if (fs.existsSync(fileName)) {
      console.log(`[chunks] ${fileName} already exists, skipping...`);
      skipped++;
    } else {
      pending.push({ index, fileName, chunk });
    }
    index++;
  }

  console.log(
    `[chunks] Generating summaries for ${date} (${pending.length} of ${expected} chunks, ${pool.size} at a time)...`,
  );
  if (pending.length === 0) {
    console.log(`[chunks] All ${skipped} chunk summaries already exist`);
    return "skipped";
  }

  const shapeRetries: ChunkShapeRetry[] = [];
  let wrote = 0;
  let started = 0;
  let finished = 0;

  try {
    await pool.map(pending, async (job, ai) => {
      const startedAt = ++started;
      console.log(
        `[chunks] Generating ${job.fileName} (started ${startedAt}, finished ${finished} of ${pending.length})`,
      );
      const aiPrompt = chunkSummaryPrompt(job.index, expected, existingEntitiesTable, job.chunk);
      let summary = await ai.runJsonPrompt(aiPrompt, { effort: "low" });
      let check = checkChunkSummary(summary);
      let attempts = 1;
      const firstProblems = check.ok ? [] : check.problems;
      while (!check.ok && attempts < SHAPE_ATTEMPTS) {
        console.warn(
          `[chunks] ${job.fileName} failed shape check (attempt ${attempts}/${SHAPE_ATTEMPTS}): ${check.problems.join("; ")}`,
        );
        summary = await ai.runJsonPrompt(shapeRetryPrompt(check.problems), {
          effort: "low",
          timeout: 0,
        });
        attempts++;
        check = checkChunkSummary(summary);
      }
      if (attempts > 1) {
        shapeRetries.push({
          file: path.basename(job.fileName),
          attempts,
          recovered: check.ok,
          problems: firstProblems,
        });
      }
      if (!check.ok) {
        throw new Error(
          `${job.fileName} is not a SessionChunkSummary after ${attempts} attempts:\n- ${check.problems.join("\n- ")}`,
        );
      }
      fs.writeFileSync(job.fileName, summary);
      wrote++;
      finished++;
      console.log(
        `[chunks] Wrote ${job.fileName} (started ${started}, finished ${finished} of ${pending.length})`,
      );
    });
  } catch (error) {
    if (shapeRetries.length > 0) recordShapeRetries(date, shapeRetries);
    throw error;
  } finally {
    const usage = phaseUsageRecord("chunks", previousUsage);
    if (usage) {
      meta.usage = usage;
      writeMeta();
    }
  }

  recordShapeRetries(date, shapeRetries);
  console.log(`[chunks] Wrote ${wrote} chunk(s), skipped ${skipped}`);
  return "wrote";
}

export async function generateMerged(
  pool: AiPool,
  date: string,
  options: { force?: boolean } = {},
): Promise<"wrote" | "skipped"> {
  const outPath = mergedJsonPath(date);
  if (!options.force && fs.existsSync(outPath)) {
    console.log(`[merge] ${outPath} already exists, skipping (use --force to redo)`);
    return "skipped";
  }

  const found = countExistingChunks(date);
  if (found === 0) {
    throw new Error(
      `Cannot merge ${date}: no summary-*.json files in ${summariesDir(date)}. Run the chunks step first.`,
    );
  }
  const meta = readChunkMeta(date);
  if (meta && found < meta.chunkCount) {
    throw new Error(
      `Cannot merge ${date}: ${found} of ${meta.chunkCount} chunk summaries exist. Finish the chunks step first.`,
    );
  }

  ensureSummariesFolder(date);
  const allData = generateSessionData(summariesDir(date));
  let mergedData;
  if (allData.summaries.length === 1) {
    // Nothing to deduplicate across chunks: the one summary already covers the session.
    console.log(`[merge] ${date} has one chunk summary; writing merged.json without AI`);
    noteUsagePhase("merge", `${date}: 1 chunk, merged without AI`);
    mergedData = mergeSingleSummary(allData.summaries[0]);
  } else {
    console.log(`[merge] Merging ${allData.summaries.length} chunk summaries for ${date} (${pool.size} at a time)...`);
    noteUsagePhase("merge", `${date}: ${allData.summaries.length} chunk summaries`);
    mergedData = await mergeSessionData(pool, allData);
  }
  fs.writeFileSync(outPath, JSON.stringify(mergedData, null, 2));
  console.log(`[merge] Wrote ${outPath}`);
  return "wrote";
}
