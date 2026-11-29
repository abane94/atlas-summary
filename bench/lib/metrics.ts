/**
 * Deterministic checks on one merged.json. No AI: the same inputs always give
 * the same numbers, so these are safe to compare across versions.
 */
import fs from "node:fs";
import path from "node:path";
import type { BenchKey } from "./types.ts";

// Loose shape of merged.json; older outputs may miss fields.
export interface MergedLike {
  plotSections?: { title: string; bullets: string[] }[];
  chronologicalEvents?: string[];
  entities?: Record<string, {
    notes?: string[]; titles?: string[]; personality?: string[];
    quotesThemes?: string[]; openQuestions?: string[];
  }>;
  misTranscriptions?: { likely: string; heard: string[] | string; notes?: string }[];
  openQuestions?: string[];
  newTerms?: { name: string; notes?: string[] }[];
}

export interface Hit { id: string; match: string; where: string }

export interface Metrics {
  counts: {
    plotSections: number;
    plotBullets: number;
    chronologicalEvents: number;
    entities: number;
    entityNotes: number;
    sessionQuestions: number;
    entityQuestions: number;
    misTranscriptions: number;
    newTerms: number;
    /** Characters of note text (everything except mis-transcriptions). */
    noteChars: number;
  };
  cleanliness: {
    /** Merge plumbing words leaking into the notes ("row", "chunk", ...). */
    leakWords: Hit[];
    /** Out-of-character / forbidden patterns, global and from the key. */
    forbidden: Hit[];
    /** Heard spellings the output itself lists as wrong, still used in the notes. */
    misheardInNotes: string[];
    /** Mis-transcriptions with no intended term. */
    emptyLikely: number;
    /** New terms that are also entities. */
    termsThatAreEntities: string[];
    /** Pairs of open questions (session and per entity) that ask the same thing. */
    duplicateQuestions: [string, string][];
    /** Pairs of plot bullets that say nearly the same thing. */
    nearDuplicateBullets: [string, string][];
  };
  accuracy: {
    /** Mid-sentence capitalized words found in neither the transcript nor the known names. */
    unknownNames: { name: string; count: number; example: string }[];
    /** Mis-transcriptions that contradict the key's known mishearings. */
    wrongMishearings: { heard: string; likely: string; expected: string | null }[];
  };
  chunks?: { count: number; misTranscriptionRows: number; emptyLikelyRows: number };
}

/** Patterns that are wrong in any session's notes. Key-specific ones are added. */
export const GLOBAL_FORBIDDEN = [
  { id: "player-absent", pattern: "\\bplayer (was |is )?absent\\b|\\(player absent\\)", why: "out-of-character: who attended" },
  { id: "fourth-wall", pattern: "fourth[- ]wall", why: "out-of-character joke" },
  { id: "dm-notes", pattern: "\\bper the DM'?s notes\\b|\\bDM'?s (prep|notes)\\b", why: "out-of-character: DM prep" },
  { id: "real-year", pattern: "\\b(19|20)\\d\\d\\b", why: "real-world date" },
];

const LEAK_RE = /\b(rows?|inputs?|chunks?|batch(?:es)?|the merge)\b/gi;

/** Text of every note field, tagged with where it came from. Mis-transcriptions excluded. */
export function noteSegments(merged: MergedLike): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  for (const section of merged.plotSections ?? []) {
    for (const bullet of section.bullets ?? []) out.push({ where: `plot: ${section.title}`, text: bullet });
  }
  for (const event of merged.chronologicalEvents ?? []) out.push({ where: "chronology", text: event });
  for (const [name, entity] of Object.entries(merged.entities ?? {})) {
    for (const field of ["notes", "titles", "personality", "quotesThemes", "openQuestions"] as const) {
      for (const text of entity[field] ?? []) out.push({ where: `entity: ${name}`, text });
    }
  }
  for (const q of merged.openQuestions ?? []) out.push({ where: "open questions", text: q });
  for (const term of merged.newTerms ?? []) {
    for (const text of term.notes ?? []) out.push({ where: `term: ${term.name}`, text });
  }
  return out.filter((s) => typeof s.text === "string");
}

export function normalize(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}

function words(text: string): Set<string> {
  return new Set(normalize(text).split(" ").filter((w) => w.length >= 3));
}

/** Jaccard similarity of the word sets (words of 3+ letters). */
export function similarity(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared);
}

function sharedWords(a: string, b: string): number {
  const wb = words(b);
  let shared = 0;
  for (const w of words(a)) if (wb.has(w)) shared++;
  return shared;
}

/**
 * Pairs that say the same thing: identical after normalizing, or at least
 * 60% word overlap with 3+ shared words (short texts overlap by accident:
 * "What is Moxie?" vs "What is Moxie hunting?").
 */
export function similarPairs(items: string[], threshold: number): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const same = normalize(items[i]) === normalize(items[j]);
      if (same || (similarity(items[i], items[j]) >= threshold && sharedWords(items[i], items[j]) >= 3)) {
        pairs.push([items[i], items[j]]);
      }
    }
  }
  return pairs;
}

function heardList(row: { heard: string[] | string }): string[] {
  return Array.isArray(row.heard) ? row.heard : [row.heard];
}

/**
 * Capitalized words in the middle of a sentence are names. One that appears
 * nowhere in the transcript and is not a known name was invented, usually
 * from a mishearing ("Kawaica", "Hanzuni").
 */
export function findUnknownNames(
  segments: { text: string }[],
  transcriptText: string,
  knownNames: string[],
): { name: string; count: number; example: string }[] {
  const known = new Set<string>();
  for (const w of normalize(transcriptText).split(" ")) known.add(w);
  for (const name of knownNames) for (const w of normalize(name).split(" ")) known.add(w);
  const found = new Map<string, { name: string; count: number; example: string }>();
  // Second letter lowercase skips acronyms (NPC); stopping at "-" checks only
  // the name in "Northic-like" or "Goblin-script".
  const re = /(?<=[a-z0-9,;:]\s+|[('"‘“]\s?)([A-Z][a-z][a-zA-Z]+)(?:'s)?(?![a-zA-Z])/g;
  for (const { text } of segments) {
    for (const match of text.matchAll(re)) {
      const name = match[1];
      const key = name.toLowerCase();
      if (known.has(key) || known.has(key.replace(/s$/, ""))) continue;
      const entry = found.get(key) ?? { name, count: 0, example: text.slice(0, 160) };
      entry.count++;
      found.set(key, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.count - a.count);
}

function forbiddenHits(
  segments: { where: string; text: string }[],
  patterns: { id: string; pattern: string }[],
): Hit[] {
  const hits: Hit[] = [];
  for (const { id, pattern } of patterns) {
    const re = new RegExp(pattern, "gi");
    for (const seg of segments) {
      for (const m of seg.text.matchAll(re)) hits.push({ id, match: m[0], where: seg.where });
    }
  }
  return hits;
}

function wrongMishearings(merged: MergedLike, key: BenchKey): Metrics["accuracy"]["wrongMishearings"] {
  const out: Metrics["accuracy"]["wrongMishearings"] = [];
  for (const row of merged.misTranscriptions ?? []) {
    const likely = normalize(row.likely ?? "");
    if (!likely) continue;
    for (const heard of heardList(row)) {
      const expected = key.mishearings.find((m) => normalize(m.heard) === normalize(heard));
      if (!expected) continue;
      const wrongGuess = (expected.wrongGuesses ?? []).some((g) => normalize(g) === likely);
      const mismatch = expected.correct != null && normalize(expected.correct) !== likely;
      if (wrongGuess || mismatch) out.push({ heard, likely: row.likely, expected: expected.correct });
    }
  }
  return out;
}

/** Chunk summaries next to merged.json, if any. */
function chunkStats(dir: string): Metrics["chunks"] | undefined {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^summary-\d+\.json$/.test(f)) : [];
  if (files.length === 0) return undefined;
  let rows = 0;
  let empty = 0;
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    for (const row of data.misTranscriptions ?? []) {
      rows++;
      if (!String(row.likely ?? "").trim()) empty++;
    }
  }
  return { count: files.length, misTranscriptionRows: rows, emptyLikelyRows: empty };
}

export function computeMetrics(
  merged: MergedLike,
  key: BenchKey,
  transcriptText: string,
  options: { chunkDir?: string; extraKnownNames?: string[] } = {},
): Metrics {
  const segments = noteSegments(merged);
  const entities = merged.entities ?? {};
  const entityNames = Object.keys(entities);

  const plotBullets = (merged.plotSections ?? []).flatMap((s) => s.bullets ?? []);
  // The same question on the session list and on an entity page is fine:
  // they land on different vault pages. Only repeats within one list count.
  const questionLists = [merged.openQuestions ?? [], ...Object.values(entities).map((e) => e.openQuestions ?? [])];

  const leakWords: Hit[] = [];
  for (const seg of segments) {
    for (const m of seg.text.matchAll(LEAK_RE)) leakWords.push({ id: "leak", match: m[0], where: seg.where });
  }

  const noteText = segments.map((s) => s.text).join("\n");
  const misheardInNotes = new Set<string>();
  for (const row of merged.misTranscriptions ?? []) {
    if (!row.likely?.trim()) continue;
    for (const heard of heardList(row)) {
      if (heard.length <= 3 || normalize(heard) === normalize(row.likely)) continue;
      const re = new RegExp(`\\b${heard.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (re.test(noteText)) misheardInNotes.add(heard);
    }
  }

  const entityKeys = new Set(entityNames.map(normalize));

  return {
    counts: {
      plotSections: merged.plotSections?.length ?? 0,
      plotBullets: plotBullets.length,
      chronologicalEvents: merged.chronologicalEvents?.length ?? 0,
      entities: entityNames.length,
      entityNotes: Object.values(entities).reduce((n, e) => n + (e.notes?.length ?? 0), 0),
      sessionQuestions: merged.openQuestions?.length ?? 0,
      entityQuestions: Object.values(entities).reduce((n, e) => n + (e.openQuestions?.length ?? 0), 0),
      misTranscriptions: merged.misTranscriptions?.length ?? 0,
      newTerms: merged.newTerms?.length ?? 0,
      noteChars: noteText.length,
    },
    cleanliness: {
      leakWords,
      forbidden: forbiddenHits(segments, [...GLOBAL_FORBIDDEN, ...key.forbidden]),
      misheardInNotes: [...misheardInNotes].sort(),
      emptyLikely: (merged.misTranscriptions ?? []).filter((m) => !m.likely?.trim()).length,
      termsThatAreEntities: (merged.newTerms ?? []).map((t) => t.name).filter((n) => entityKeys.has(normalize(n))),
      duplicateQuestions: questionLists.flatMap((list) => similarPairs(list, 0.6)),
      nearDuplicateBullets: similarPairs(plotBullets, 0.6),
    },
    accuracy: {
      unknownNames: findUnknownNames(segments, transcriptText, [
        ...key.canonicalNames,
        ...entityNames,
        ...(options.extraKnownNames ?? []),
      ]),
      wrongMishearings: wrongMishearings(merged, key),
    },
    chunks: options.chunkDir ? chunkStats(options.chunkDir) : undefined,
  };
}
