import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Token usage per AI call, totalled per pipeline phase.
 *
 * Turned on with AI_USAGE=1, or by startUsageTracking() (the CLI always calls
 * it; AI_USAGE / --usage there only decides whether the table is printed).
 * When on, every call
 * recorded by prompt-log.js adds its usage to the phase it ran in, and the
 * prompt log gets a `usage` block per call.
 *
 * Phases come from `withUsagePhase(name, fn)`. AsyncLocalStorage carries the
 * name through pool jobs, so concurrent prompts land in the right phase.
 * Calls made outside any phase count as "other".
 *
 * @typedef {{
 *   inputTokens: number,
 *   cacheWriteTokens: number,
 *   cacheReadTokens: number,
 *   outputTokens: number,
 *   thinkingTokens?: number,
 *   costUsd?: number,
 *   apiMs?: number,
 * }} CallUsage
 *
 * @typedef {{
 *   calls: number,
 *   callsWithUsage: number,
 *   inputTokens: number,
 *   cacheWriteTokens: number,
 *   cacheReadTokens: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   costUsd: number,
 *   callsWithCost: number,
 *   maxContextTokens: number,
 *   durationMs: number,
 *   wallMs: number,
 * }} UsageTotals
 */

let trackingStarted = false;

/** Turn usage tracking on for the rest of the process, whatever AI_USAGE says. */
export function startUsageTracking() {
  trackingStarted = true;
}

/** Whether AI_USAGE is set to 1/true/yes/on. */
export function usageRequested() {
  return /^(1|true|yes|on)$/i.test((process.env.AI_USAGE ?? "").trim());
}

/** Whether usage tracking is on: AI_USAGE is set or startUsageTracking() ran. */
export function usageEnabled() {
  return trackingStarted || usageRequested();
}

/** @type {AsyncLocalStorage<string>} */
const phaseStore = new AsyncLocalStorage();

/**
 * Run fn with every AI call inside it counted under `phase`. When tracking is
 * on, the phase gets a row even if it makes no AI calls (e.g. a one-chunk
 * merge), and its wall-clock time is recorded.
 * @template T
 * @param {string} phase
 * @param {() => T} fn
 * @returns {T}
 */
export function withUsagePhase(phase, fn) {
  if (!usageEnabled()) return phaseStore.run(phase, fn);
  const totals = totalsFor(phase);
  const started = Date.now();
  const result = phaseStore.run(phase, fn);
  const addWall = () => {
    totals.wallMs += Date.now() - started;
  };
  if (result && typeof (/** @type {any} */ (result).then) === "function") {
    return /** @type {T} */ (/** @type {any} */ (result).finally(addWall));
  }
  addWall();
  return result;
}

/** Phase → notes shown under the usage table (chunk counts, skipped AI, ...). @type {Map<string, string[]>} */
const notesByPhase = new Map();

/**
 * Attach a note to a phase for the usage summary. No-op when tracking is off.
 * @param {string} phase
 * @param {string} note
 */
export function noteUsagePhase(phase, note) {
  if (!usageEnabled()) return;
  totalsFor(phase);
  const notes = notesByPhase.get(phase) ?? [];
  notes.push(note);
  notesByPhase.set(phase, notes);
}

/** Phase of the current async context, or "other". */
export function currentUsagePhase() {
  return phaseStore.getStore() ?? "other";
}

/**
 * @param {any} obj
 * @param {string[]} keys
 * @returns {number | undefined}
 */
function pickNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Normalize a backend's raw result into CallUsage, or undefined when the
 * backend reported no token counts.
 *
 * - claude-cli: raw.envelope.usage (snake_case), raw.envelope.total_cost_usd
 * - claude (API): raw.usage (snake_case); the API does not return cost
 * - cursor: raw.envelope.usage if cursor-agent reports it (either casing)
 *
 * @param {any} raw
 * @returns {CallUsage | undefined}
 */
export function extractUsage(raw) {
  const envelope = raw?.envelope;
  const u = envelope?.usage ?? raw?.usage;
  if (!u || typeof u !== "object") return undefined;

  const inputTokens = pickNumber(u, ["input_tokens", "inputTokens"]);
  const outputTokens = pickNumber(u, ["output_tokens", "outputTokens"]);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;

  /** @type {CallUsage} */
  const usage = {
    inputTokens: inputTokens ?? 0,
    cacheWriteTokens:
      pickNumber(u, ["cache_creation_input_tokens", "cacheCreationInputTokens", "cacheWriteTokens"]) ?? 0,
    cacheReadTokens:
      pickNumber(u, ["cache_read_input_tokens", "cacheReadInputTokens", "cacheReadTokens"]) ?? 0,
    outputTokens: outputTokens ?? 0,
  };
  const thinking =
    pickNumber(u.output_tokens_details, ["thinking_tokens"]) ??
    pickNumber(u, ["thinkingTokens"]);
  if (thinking !== undefined) usage.thinkingTokens = thinking;
  const cost = pickNumber(envelope, ["total_cost_usd"]);
  if (cost !== undefined) usage.costUsd = cost;
  const apiMs = pickNumber(envelope, ["duration_api_ms"]);
  if (apiMs !== undefined) usage.apiMs = apiMs;
  return usage;
}

/** Everything the model read for this call: uncached + cache write + cache read. */
export function contextTokens(/** @type {CallUsage} */ usage) {
  return usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;
}

/** @returns {UsageTotals} */
function emptyTotals() {
  return {
    calls: 0,
    callsWithUsage: 0,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    costUsd: 0,
    callsWithCost: 0,
    maxContextTokens: 0,
    durationMs: 0,
    wallMs: 0,
  };
}

/** Phase → totals, in the order phases first appeared. @type {Map<string, UsageTotals>} */
const totalsByPhase = new Map();

/**
 * Add one finished call to its phase.
 * @param {string} phase
 * @param {CallUsage | undefined} usage
 * @param {number} durationMs
 */
export function recordUsage(phase, usage, durationMs) {
  const t = totalsFor(phase);
  t.calls++;
  t.durationMs += durationMs;
  if (!usage) return;
  t.callsWithUsage++;
  t.inputTokens += usage.inputTokens;
  t.cacheWriteTokens += usage.cacheWriteTokens;
  t.cacheReadTokens += usage.cacheReadTokens;
  t.outputTokens += usage.outputTokens;
  t.thinkingTokens += usage.thinkingTokens ?? 0;
  if (usage.costUsd !== undefined) {
    t.costUsd += usage.costUsd;
    t.callsWithCost++;
  }
  t.maxContextTokens = Math.max(t.maxContextTokens, contextTokens(usage));
}

/** @param {string} phase */
function totalsFor(phase) {
  let t = totalsByPhase.get(phase);
  if (!t) {
    t = emptyTotals();
    totalsByPhase.set(phase, t);
  }
  return t;
}

/** Clear all totals and notes. For tests. */
export function resetUsage() {
  totalsByPhase.clear();
  notesByPhase.clear();
}

/** @returns {{ phases: Record<string, UsageTotals>, total: UsageTotals, notes: Record<string, string[]> }} */
export function usageSummary() {
  const total = emptyTotals();
  /** @type {Record<string, UsageTotals>} */
  const phases = {};
  for (const [phase, t] of totalsByPhase) {
    phases[phase] = { ...t };
    for (const key of /** @type {(keyof UsageTotals)[]} */ (Object.keys(t))) {
      if (key === "maxContextTokens") total[key] = Math.max(total[key], t[key]);
      else total[key] += t[key];
    }
  }
  return { phases, total, notes: Object.fromEntries(notesByPhase) };
}

/**
 * @typedef {{
 *   contextTokens: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   maxContextTokens: number,
 *   costUsd: number | null,
 *   callTimeMs: number,
 * }} UsageRecord
 */

/**
 * Compact totals for saving next to a step's output (e.g. chunks.json), added
 * onto `previous` (a resumed run's earlier usage). Undefined when tracking is
 * off or the phase made no AI calls, in which case `previous` is returned.
 * @param {string} phase
 * @param {UsageRecord} [previous]
 * @returns {UsageRecord | undefined}
 */
export function phaseUsageRecord(phase, previous) {
  const t = totalsByPhase.get(phase);
  if (!t || t.calls === 0) return previous;
  const cost = t.callsWithCost ? t.costUsd : null;
  return {
    contextTokens: (previous?.contextTokens ?? 0) + t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens,
    outputTokens: (previous?.outputTokens ?? 0) + t.outputTokens,
    thinkingTokens: (previous?.thinkingTokens ?? 0) + t.thinkingTokens,
    maxContextTokens: Math.max(previous?.maxContextTokens ?? 0, t.maxContextTokens),
    costUsd:
      cost === null && (previous?.costUsd ?? null) === null
        ? null
        : Math.round(((previous?.costUsd ?? 0) + (cost ?? 0)) * 10000) / 10000,
    callTimeMs: (previous?.callTimeMs ?? 0) + t.durationMs,
  };
}

/** @param {number} n */
function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** @param {UsageTotals} t */
function fmtCost(t) {
  if (t.callsWithCost === 0) return "-";
  return `$${t.costUsd.toFixed(2)}`;
}

/** @param {number} ms */
function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/**
 * Console table: one row per phase plus a total row. Returns "" if no calls ran.
 *
 * Columns: context = every input token the model read (uncached + cache write
 * + cache read); max ctx = largest single call; call time = summed call time
 * (calls overlap under concurrency); wall = elapsed time of the phase.
 */
export function formatUsageSummary() {
  const { phases, total, notes } = usageSummary();
  const names = Object.keys(phases);
  if (names.length === 0) return "";

  const header = ["phase", "calls", "context", "uncached", "cache wr", "cache rd", "output", "thinking", "max ctx", "cost", "call time", "wall"];
  /** @param {string} name @param {UsageTotals} t */
  const row = (name, t) => [
    name,
    t.callsWithUsage === t.calls ? String(t.calls) : `${t.calls} (${t.calls - t.callsWithUsage} n/a)`,
    fmtTokens(t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens),
    fmtTokens(t.inputTokens),
    fmtTokens(t.cacheWriteTokens),
    fmtTokens(t.cacheReadTokens),
    fmtTokens(t.outputTokens),
    t.thinkingTokens ? fmtTokens(t.thinkingTokens) : "-",
    fmtTokens(t.maxContextTokens),
    fmtCost(t),
    fmtDuration(t.durationMs),
    t.wallMs ? fmtDuration(t.wallMs) : "-",
  ];
  const rows = [header, ...names.map((n) => row(n, phases[n]))];
  if (names.length > 1) rows.push(row("total", total));

  const widths = header.map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (/** @type {string[]} */ r) =>
    r.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  ");
  const out = rows.map(line);
  out.splice(1, 0, widths.map((w) => "-".repeat(w)).join("  "));
  if (names.length > 1) out.splice(out.length - 1, 0, widths.map((w) => "-".repeat(w)).join("  "));
  for (const name of names) {
    for (const note of notes[name] ?? []) out.push(`  ${name}: ${note}`);
  }
  return out.join("\n");
}

/** Short per-call usage for the prompt log's index.log. @param {CallUsage | undefined} usage */
export function formatCallUsage(usage) {
  if (!usage) return "usage n/a";
  const parts = [
    `ctx ${fmtTokens(contextTokens(usage))}`,
    `(rd ${fmtTokens(usage.cacheReadTokens)})`,
    `out ${fmtTokens(usage.outputTokens)}`,
  ];
  if (usage.costUsd !== undefined) parts.push(`$${usage.costUsd.toFixed(3)}`);
  return parts.join(" ");
}
