/**
 * Side-by-side view of saved results. Reads only bench/results JSON files, so
 * comparing any number of versions costs nothing.
 */
import fs from "node:fs";
import path from "node:path";
import type { BenchResult, FactStatus } from "./types.ts";

/** Saved results with the file each came from (folders: their *.json files, not subfolders). */
export function loadResultFiles(inputs: string[]): { file: string; result: BenchResult }[] {
  const files: string[] = [];
  for (const input of inputs) {
    if (fs.statSync(input).isDirectory()) {
      for (const f of fs.readdirSync(input).sort()) {
        const full = path.join(input, f);
        if (f.endsWith(".json") && fs.statSync(full).isFile()) files.push(full);
      }
    } else {
      files.push(input);
    }
  }
  const loaded = files.map((file) => ({ file, result: JSON.parse(fs.readFileSync(file, "utf8")) as BenchResult }));
  // Natural label order, so v2 comes before v10. Name versions to sort the way you want.
  return loaded.sort((a, b) => a.result.label.localeCompare(b.result.label, undefined, { numeric: true }));
}

export function loadResults(inputs: string[]): BenchResult[] {
  return loadResultFiles(inputs).map((r) => r.result);
}

function table(header: string[], rows: (string | number)[][]): string {
  const cells = [header, ...rows.map((r) => r.map(String))];
  const widths = header.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => `| ${r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join(" | ")} |`;
  return [line(header), `|${widths.map((w, i) => (i === 0 ? "-".repeat(w + 2) : "-".repeat(w + 1) + ":")).join("|")}|`, ...cells.slice(1).map(line)].join("\n");
}

const MARK: Record<FactStatus, string> = { correct: "✓", partial: "½", wrong: "✗", missing: "·" };

export function formatComparison(results: BenchResult[], options: { allFacts?: boolean } = {}): string {
  if (results.length === 0) return "No results found.";
  const labels = results.map((r) => r.label);
  const out: string[] = [];
  const keys = new Set(results.map((r) => r.key.sha256));
  if (keys.size > 1) {
    out.push("⚠ These results were scored against different versions of the answer key, so coverage and questions are not directly comparable.\n");
  }

  const s = (r: BenchResult, k: "coverage" | "accuracy" | "questions" | "cleanliness") =>
    r.score[k].max ? `${r.score[k].points}/${r.score[k].max}` : "-";
  out.push("## Score\n");
  out.push(table(["", ...labels], [
    ["Total", ...results.map((r) => `${r.score.total}/${r.score.max}`)],
    ["Coverage", ...results.map((r) => s(r, "coverage"))],
    ["Accuracy", ...results.map((r) => s(r, "accuracy"))],
    ["Open questions", ...results.map((r) => s(r, "questions"))],
    ["Cleanliness", ...results.map((r) => s(r, "cleanliness"))],
  ]));

  const m = (f: (r: BenchResult) => unknown) => results.map((r) => String(f(r) ?? "-"));
  const usage = (r: BenchResult) => {
    if (!r.pipelineUsage) return "-";
    const total = Object.values(r.pipelineUsage).reduce((n, u) => n + u.costUsd, 0);
    return `$${total.toFixed(2)}`;
  };
  out.push("\n## Details\n");
  out.push(table(["", ...labels], [
    ["Facts ✓ / ½ / ✗ / ·", ...results.map((r) => ["correct", "partial", "wrong", "missing"].map((st) => r.facts.filter((f) => f.scoredStatus === st).length).join(" / "))],
    ["Unverified judge quotes", ...m((r) => r.facts.filter((f) => !f.evidenceVerified).length)],
    ["Plot bullets", ...m((r) => r.metrics.counts.plotBullets)],
    ["Note text (KB)", ...m((r) => (r.metrics.counts.noteChars / 1024).toFixed(1))],
    ["Entities", ...m((r) => r.metrics.counts.entities)],
    ["Session / entity questions", ...m((r) => `${r.metrics.counts.sessionQuestions} / ${r.metrics.counts.entityQuestions}`)],
    ["Mis-transcriptions", ...m((r) => r.metrics.counts.misTranscriptions)],
    ["Unknown names", ...m((r) => r.metrics.accuracy.unknownNames.length)],
    ["Wrong mishearings", ...m((r) => r.metrics.accuracy.wrongMishearings.length)],
    ["Forbidden hits", ...m((r) => r.metrics.cleanliness.forbidden.length)],
    ["Chunks (empty-likely rows)", ...m((r) => (r.metrics.chunks ? `${r.metrics.chunks.count} (${r.metrics.chunks.emptyLikelyRows}/${r.metrics.chunks.misTranscriptionRows})` : "-"))],
    ["Pipeline cost", ...results.map(usage)],
    ["Judge cost", ...m((r) => (r.benchUsage ? `$${r.benchUsage.costUsd.toFixed(2)}` : "-"))],
  ]));

  const ids = results[0].facts.map((f) => f.id);
  for (const r of results.slice(1)) for (const f of r.facts) if (!ids.includes(f.id)) ids.push(f.id);
  const status = (r: BenchResult, id: string) => r.facts.find((f) => f.id === id);
  const rows = ids
    .filter((id) => options.allFacts || new Set(results.map((r) => status(r, id)?.scoredStatus ?? "-")).size > 1)
    .map((id) => {
      const weight = results.map((r) => status(r, id)?.weight).find(Boolean) ?? "";
      return [`${id} (w${weight})`, ...results.map((r) => { const f = status(r, id); return f ? MARK[f.scoredStatus] : "-"; })];
    });
  out.push(`\n## Facts ${options.allFacts ? "" : "that differ between versions "}(✓ correct, ½ partial, ✗ wrong, · missing)\n`);
  out.push(rows.length ? table(["Fact", ...labels], rows) : "All versions agree on every fact.");

  out.push("\n## Problems per version\n");
  for (const r of results) {
    const items: string[] = [];
    for (const f of r.facts.filter((f) => f.scoredStatus === "wrong")) items.push(`wrong fact ${f.id}: ${f.note || f.evidence}`);
    for (const e of r.judgeErrors.filter((e) => e.verified)) items.push(`contradiction: "${e.quote}": ${e.problem}`);
    for (const w of r.metrics.accuracy.wrongMishearings) items.push(`mishearing "${w.heard}" → "${w.likely}" (expected ${w.expected ?? "unknown"})`);
    for (const u of r.metrics.accuracy.unknownNames) items.push(`unknown name "${u.name}" ×${u.count}`);
    for (const h of r.metrics.cleanliness.forbidden) items.push(`forbidden ${h.id}: "${h.match}" in ${h.where}`);
    out.push(`**${r.label}**${items.length ? "" : ": none"}`);
    for (const i of items) out.push(`- ${i}`);
    out.push("");
  }
  return out.join("\n");
}
