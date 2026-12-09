import fs from 'fs';
import path from 'path';
import type { DedupedMisTranscription, EntityUpdate, MergedSessionData, MisTranscription, NewTerm, PlotSection, SessionChunkSummary } from './types/session.ts';
import type { AiPool } from './ai.js';
import { chunkSummaryProblems } from './chunk-summary.ts';
import { renderPrompt } from './prompts.ts';

// Parse all summary-*.json files in `dir` (summaries/<date>, or a run subdir) in order.
function loadAllSummaries(dir: string): SessionChunkSummary[] {
    let hasNext = true;
    const summaries: SessionChunkSummary[] = [];
    let i = 0;
    while (hasNext) {
        const summaryPath = path.join(dir, `summary-${i}.json`);
        if (fs.existsSync(summaryPath)) {
            let data: unknown;
            try {
                data = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
            } catch (error) {
                console.error(`Error parsing ${summaryPath}: ${error}`);
                hasNext = false;
                process.exit(1);
            }
            const problems = chunkSummaryProblems(data);
            if (problems.length > 0) {
                throw new Error(
                    `${summaryPath} is not a SessionChunkSummary:\n- ${problems.join("\n- ")}\nRegenerate this chunk.`,
                );
            }
            summaries.push(data as SessionChunkSummary); // shape checked by chunkSummaryProblems above
            i++;

        } else {
            let next = i + 1;
            if (fs.existsSync(path.join(dir, `summary-${next}.json`))) {
                i = next;
            } else {
                hasNext = false;
            }
        }
    }
    console.log(`Loaded ${summaries.length} summaries from ${dir}`);
    return summaries;
}

/** Chunk summaries in `dir` (summaries/<date>, or a `--subdir` run folder inside it). */
export function generateSessionData(dir: string): { summaries: SessionChunkSummary[] } {
    const summaries = loadAllSummaries(dir);
    return { summaries };
}

/**
 * merged.json for a session that was summarized as one chunk. The merge
 * prompts only combine duplicates across chunk summaries, so with one summary
 * there is nothing for them to do. Only misTranscriptions change shape: rows
 * with the same intended term are grouped in code.
 */
export function mergeSingleSummary(summary: SessionChunkSummary): MergedSessionData {
    const groups = new Map<string, DedupedMisTranscription>();
    for (const row of summary.misTranscriptions) {
        const likely = row.likely.trim();
        const heard = row.heard.trim();
        const key = (likely || `?${heard}`).toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
        const group = groups.get(key) ?? { likely, heard: [], notes: "" };
        if (heard && !group.heard.includes(heard)) group.heard.push(heard);
        const notes = row.notes.trim();
        if (notes && !group.notes.includes(notes)) {
            group.notes = group.notes ? `${group.notes} ${notes}` : notes;
        }
        groups.set(key, group);
    }
    return cleanMergedSessionData({
        plotSections: summary.plotSections,
        chronologicalEvents: summary.chronologicalEvents,
        entities: summary.entities,
        dedupedEntities: {},
        misTranscriptions: [...groups.values()],
        openQuestions: summary.openQuestions,
        newTerms: summary.newTerms,
    });
}

export async function mergeSessionData(pool: AiPool, sessionData: { summaries: SessionChunkSummary[] }): Promise<MergedSessionData> {
    const flatMisTranscriptions: MisTranscription[] = [];
    const merged: MergedSessionData = {
        plotSections: [],
        chronologicalEvents: [],
        entities: {},
        dedupedEntities: {},
        misTranscriptions: [],
        openQuestions: [],
        newTerms: [],
    }

    for (const summary of sessionData.summaries) {
        merged.plotSections.push(...summary.plotSections);
        merged.chronologicalEvents.push(...summary.chronologicalEvents);
        flatMisTranscriptions.push(...summary.misTranscriptions);
        merged.openQuestions.push(...summary.openQuestions);
        merged.newTerms.push(...summary.newTerms);  //// -------------

        for (const [key, value] of Object.entries(summary.entities)) {
            if (merged.entities[key]) {
                merged.entities[key].notes.push(...value.notes);
                merged.entities[key].titles.push(...value.titles);
                merged.entities[key].personality.push(...value.personality);
                merged.entities[key].quotesThemes.push(...value.quotesThemes);
                merged.entities[key].openQuestions.push(...value.openQuestions);
            } else {
                merged.entities[key] = {
                    ...value,
                    notes: [...value.notes],
                    titles: [...value.titles],
                    personality: [...value.personality],
                    quotesThemes: [...value.quotesThemes],
                    openQuestions: [...value.openQuestions],
                };
            }
        }
        const dedupedNewTerms: NewTerm[] = [];
        for (const newTerm of merged.newTerms) {
            let existing = dedupedNewTerms.find(term => term.name === newTerm.name);
            if (existing) {
                existing.notes.push(...newTerm.notes);
            } else {
                dedupedNewTerms.push({name: newTerm.name, notes: newTerm.notes});
            }
        }
        merged.newTerms = dedupedNewTerms;
    }

    const glossary = glossaryBlock(buildGlossary(flatMisTranscriptions));

    const plotSectionsP = pool.run((ai) => ai.runJsonPrompt(
        mergePrompts.plotSections(merged.plotSections, glossary),
        { timeout: 60_000, effort: "medium" },
    ));

    const chronologicalEventsP = pool.run((ai) => ai.runJsonPrompt(
        mergePrompts.chronologicalEvents(merged.chronologicalEvents, glossary),
        { timeout: 60_000, effort: "medium" },
    ));

    const entitiesP = pool.run((ai) => ai.runJsonPrompt(
        mergePrompts.entities(collectEntityReports(sessionData.summaries), glossary),
        { timeout: 60_000, effort: "medium" },
    ));

    const termsP = pool.run((ai) => ai.runJsonPrompt(
        mergePrompts.newTerms(merged.newTerms, Object.keys(merged.entities), glossary),
        { timeout: 60_000, effort: "medium" },
    ));

    const misTranscriptionsP = pool.run((ai) => ai.runJsonPrompt(
        mergePrompts.misTranscriptions(flatMisTranscriptions),
        { timeout: 90_000, effort: "medium" },
    ));

    // Runs after the entity merge so it can also prune each entity's open
    // questions against the whole-session plot (the entity prompt never sees it).
    const openQuestionsP = entitiesP.then((entitiesRaw) => {
        const entityQuestions: Record<string, string[]> = {};
        for (const [name, entity] of Object.entries(parseEntities(entitiesRaw))) {
            if (entity.openQuestions?.length) entityQuestions[name] = entity.openQuestions;
        }
        return pool.run((ai) => ai.runJsonPrompt(
            mergePrompts.openQuestions(merged.openQuestions, entityQuestions, merged.plotSections, glossary),
            { timeout: 60_000, effort: "medium" },
        ));
    });

    const [plotSections, chronologicalEvents, entities, terms, misTranscriptions, openQuestions] = await pool.settle([
        plotSectionsP,
        chronologicalEventsP,
        entitiesP,
        termsP,
        misTranscriptionsP,
        openQuestionsP,
    ]);
    const questions = JSON.parse(openQuestions);
    merged.plotSections = JSON.parse(plotSections).plotSections;
    merged.chronologicalEvents = JSON.parse(chronologicalEvents).events;
    merged.entities = applyEntityQuestions(parseEntities(entities), questions.entityOpenQuestions);
    merged.newTerms = JSON.parse(terms).terms;
    merged.misTranscriptions = JSON.parse(misTranscriptions).misTranscriptions;
    merged.openQuestions = questions.openQuestions;
    return cleanMergedSessionData(merged);
}

/** One chunk's report on an entity, as the entity merge sees it. Empty fields are left out. */
export interface EntityReport {
    /** 1-based position of the chunk in the session: a higher number is later. */
    chunk: number;
    entityType: EntityUpdate["entityType"];
    otherEntityType?: string;
    existing?: string;
    notes?: string[];
    titles?: string[];
    personality?: string[];
    quotesThemes?: string[];
    openQuestions?: string[];
}

const REPORT_LISTS = ["notes", "titles", "personality", "quotesThemes", "openQuestions"] as const;

/**
 * Entity name → each chunk's report on it, in session order. Keeping the
 * reports apart (instead of one concatenated list per entity) lets the merge
 * see which claim came later, so a correction made at the table ("Kendall is
 * Elkar's son, not his mother") can replace the earlier claim.
 */
export function collectEntityReports(summaries: SessionChunkSummary[]): Record<string, EntityReport[]> {
    const out: Record<string, EntityReport[]> = {};
    summaries.forEach((summary, i) => {
        for (const [name, entity] of Object.entries(summary.entities)) {
            const report: EntityReport = { chunk: i + 1, entityType: entity.entityType };
            if (entity.otherEntityType) report.otherEntityType = entity.otherEntityType;
            if (entity.existing?.trim()) report.existing = entity.existing;
            for (const field of REPORT_LISTS) {
                if (entity[field]?.length) report[field] = [...entity[field]];
            }
            (out[name] ??= []).push(report);
        }
    });
    return out;
}

function parseEntities(raw: string): Record<string, EntityUpdate> {
    return JSON.parse(raw).entities ?? {};
}

/**
 * Replace each entity's open questions with the pruned list. Entities the
 * response left out keep their questions, so a dropped key loses nothing.
 */
export function applyEntityQuestions(
    entities: Record<string, EntityUpdate>,
    pruned: Record<string, string[]> | undefined,
): Record<string, EntityUpdate> {
    if (!pruned || typeof pruned !== "object") return entities;
    const out: Record<string, EntityUpdate> = {};
    for (const [name, entity] of Object.entries(entities)) {
        const questions = pruned[name];
        out[name] = Array.isArray(questions) ? { ...entity, openQuestions: questions } : entity;
    }
    return out;
}

const json4 = (value: unknown) => JSON.stringify(value, null, 4);

/** The glossaryBlock input of the merge prompts: prompts/merge/glossary, or "" with no glossary. */
export function glossaryBlock(glossary: string): string {
    return glossary ? renderPrompt("merge/glossary", { glossary }) : "";
}

/**
 * Merge prompts. Text: prompts/merge/*.prompt.toml, each opening with the
 * imported merge/preamble. `glossary` is the output of glossaryBlock.
 */
export const mergePrompts = {
    plotSections: (plotSections: PlotSection[], glossary: string) =>
        renderPrompt("merge/plot-sections", { glossaryBlock: glossary, plotSections: json4(plotSections) }),
    chronologicalEvents: (events: string[], glossary: string) =>
        renderPrompt("merge/chronological-events", { glossaryBlock: glossary, events: json4(events) }),
    entities: (reports: Record<string, EntityReport[]>, glossary: string) =>
        renderPrompt("merge/entities", { glossaryBlock: glossary, entities: json4(reports) }),
    newTerms: (newTerms: NewTerm[], entityNames: string[], glossary: string) =>
        renderPrompt("merge/new-terms", {
            entityNames: JSON.stringify(entityNames),
            glossaryBlock: glossary,
            newTerms: json4(newTerms),
        }),
    misTranscriptions: (rows: MisTranscription[]) =>
        renderPrompt("merge/mis-transcriptions", { misTranscriptions: json4(rows) }),
    openQuestions: (
        sessionQuestions: string[],
        entityQuestions: Record<string, string[]>,
        plotSections: PlotSection[],
        glossary: string,
    ) =>
        renderPrompt("merge/open-questions", {
            glossaryBlock: glossary,
            sessionQuestions: json4(sessionQuestions),
            entityQuestions: json4(entityQuestions),
            plotSections: json4(plotSections),
        }),
};

/**
 * "heard → likely" lines the merge prompts use to rewrite misheard names.
 * A hearing gets a line only when every row that reported it agrees on one
 * intended term. If any chunk left it unknown or guessed something else, the
 * guess is too shaky to rewrite the notes with (one chunk guessing "Gloom and
 * Zag" was "Glimmen" turned a real item into Walker's dragon). A guess whose
 * own notes hedge it ("possibly", "uncertain") counts as unknown too.
 */
const HEDGED_NOTE = /\b(possibly|uncertain|unsure|maybe|might be|not sure)\b/i;

export function buildGlossary(rows: MisTranscription[]): string {
    const byHeard = new Map<string, { heard: string; likely: Set<string>; display: string; unknown: boolean }>();
    for (const row of rows) {
        const heard = row.heard.trim();
        if (!heard) continue;
        const key = normalizeKey(heard);
        const entry = byHeard.get(key) ?? { heard, likely: new Set<string>(), display: "", unknown: false };
        const likely = row.likely.trim();
        if (likely && !HEDGED_NOTE.test(row.notes ?? "")) {
            entry.likely.add(normalizeKey(likely));
            entry.display ||= likely;
        } else {
            entry.unknown = true;
        }
        byHeard.set(key, entry);
    }
    const lines: string[] = [];
    for (const [key, entry] of byHeard) {
        if (entry.unknown || entry.likely.size !== 1) continue;
        if (entry.likely.has(key)) continue;
        lines.push(`- ${entry.heard} → ${entry.display}`);
    }
    return lines.join("\n");
}

//#region post-processing
/** Lowercase, drop punctuation, collapse whitespace: the key used to spot duplicates. */
export function normalizeKey(text: string): string {
    return text.toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}

/** A likely value this long is a misheard phrase, not a name or term. */
const MAX_LIKELY_WORDS = 5;

function uniqueByKey(items: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
        const trimmed = typeof item === "string" ? item.trim() : "";
        const key = normalizeKey(trimmed);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
    }
    return out;
}

function cleanMisTranscriptions(rows: DedupedMisTranscription[]): DedupedMisTranscription[] {
    const groups = new Map<string, DedupedMisTranscription>();
    for (const row of rows ?? []) {
        const likely = (row.likely ?? "").trim();
        if (!likely || likely.split(/\s+/).length > MAX_LIKELY_WORDS) continue;
        const key = normalizeKey(likely);
        const group = groups.get(key) ?? { likely, heard: [], notes: "" };
        group.heard.push(...(row.heard ?? []));
        const notes = (row.notes ?? "").trim();
        if (notes && !group.notes.includes(notes)) {
            group.notes = group.notes ? `${group.notes} ${notes}` : notes;
        }
        groups.set(key, group);
    }
    const out: DedupedMisTranscription[] = [];
    for (const [key, group] of groups) {
        group.heard = uniqueByKey(group.heard).filter((h) => normalizeKey(h) !== key);
        if (group.heard.length > 0) out.push(group);
    }
    return out;
}

function cleanEntities(entities: Record<string, EntityUpdate>): Record<string, EntityUpdate> {
    const out: Record<string, EntityUpdate> = {};
    for (const [name, entity] of Object.entries(entities ?? {})) {
        out[name] = {
            ...entity,
            notes: uniqueByKey(entity.notes ?? []),
            titles: uniqueByKey(entity.titles ?? []),
            personality: uniqueByKey(entity.personality ?? []),
            quotesThemes: uniqueByKey(entity.quotesThemes ?? []),
            openQuestions: uniqueByKey(entity.openQuestions ?? []),
        };
    }
    return out;
}

/** Merge terms with the same name and drop terms that are already entities. */
function cleanNewTerms(terms: NewTerm[], entities: Record<string, EntityUpdate>): NewTerm[] {
    const entityKeys = new Set(Object.keys(entities).map(normalizeKey));
    const byKey = new Map<string, NewTerm>();
    for (const term of terms ?? []) {
        const name = (term.name ?? "").trim();
        const key = normalizeKey(name);
        if (!key || entityKeys.has(key)) continue;
        const existing = byKey.get(key);
        if (existing) existing.notes.push(...(term.notes ?? []));
        else byKey.set(key, { name, notes: [...(term.notes ?? [])] });
    }
    return [...byKey.values()].map((t) => ({ ...t, notes: uniqueByKey(t.notes) }));
}

/**
 * Deterministic cleanup after the merge, for what the prompts cannot be
 * trusted to do: drop mis-transcriptions with no intended term (or a whole
 * misheard phrase as the "term"), drop exact duplicates, and drop new terms
 * that are already entities.
 */
export function cleanMergedSessionData(data: MergedSessionData): MergedSessionData {
    const entities = cleanEntities(data.entities);
    return {
        ...data,
        chronologicalEvents: (data.chronologicalEvents ?? []).filter((e) => typeof e === "string" && e.trim()),
        entities,
        misTranscriptions: cleanMisTranscriptions(data.misTranscriptions),
        openQuestions: uniqueByKey(data.openQuestions ?? []),
        newTerms: cleanNewTerms(data.newTerms, entities),
    };
}
//#endregion
