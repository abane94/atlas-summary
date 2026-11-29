import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
// import { MergedSessionData, SessionChunkSummary } from './types/session.ts';
import type { AiPool } from './ai.js';
import { chunkSummaryProblems } from './chunk-summary.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));


//#region types
export interface SessionChunkSummary {
    /**
     * a conprehensive summary with important plot points of the events of the DND session. Formatted in a way that could be pasted into my notes
     * Thematic plot summary (the ### sections at the top).
     * Prefer sections over a flat list so themes survive merging.
     */
    plotSections: PlotSection[];
  
    /** Numbered chronological beat list — plain strings, already flattened. */
    chronologicalEvents: string[];
  
    /**
     * Character / concept / place / faction updates keyed by canonical name.
     * Use the best spelling you know (e.g. "Gerk", "Plymouth Gawater", "Mother's Prayer").
     * Do not include any entities that do not have any useful ifonrmation to go along with them. Or entites that the party already knows of and know all relevant information on.
     */
    entities: Record<string, EntityUpdate>;
  
    /** Likely ASR / spelling issues. Do not include any known misspellings/transcription issues */
    misTranscriptions: MisTranscription[];
  
    /** Session-level questions still open after this chunk. */
    openQuestions: string[];
  
    /** Newly introduced terms/concepts worth adding to campaign notes. */
    newTerms: NewTerm[];
  }
  
  export interface PlotSection {
    /** Section heading; use "Overview" if the source had no thematic headers. */
    title: string;
    /** Flatten nested bullets into one string each (include sub-detail in the same string if needed). */
    bullets: string[];
  }
  
  export interface EntityUpdate {
    /**
     * One-line prior context if the model restates known identity
     * (e.g. "Half-orc barbarian, party ambassador"). Empty string if none.
     */
    existing: string;
  
    /** Entity type that is being described **/
    entityType: 'Location' | 'NPC' | 'ITEM' | 'GROUP' | 'PLAYER' | 'CONCEPT' | 'OTHER';
  
    /** A description of the entity if it does not match an existing entityType option **/
    otherEntityType?: string;
  
    /**
     * Facts established or reinforced in this chunk.
     * Covers "New Information", "Updates", and "Confirmed Information".
     */
    notes: string[];
  
    /** Titles, roles, epithets gained or confirmed (e.g. "Child of the Tree"). */
    titles: string[];
  
    /** Personality, philosophy, motives stated this chunk. */
    personality: string[];
  
    /** Notable quotes or recurring themes attributed to this entity. */
    quotesThemes: string[];
  
    /** Unresolved questions specifically about this entity. */
    openQuestions: string[];
  }
  
  /** One hearing from a single chunk. Grouping happens when the session is merged. */
  export interface MisTranscription {
    /** What the transcript said. One spelling, not a slash-joined list. */
    heard: string;
    /** Best guess for the intended term; empty string if unknown. */
    likely: string;
    /** Why / context. Empty string if none. */
    notes: string;
  }

  /** Same intended term across chunks, with every distinct hearing collected. */
  export interface DedupedMisTranscription {
    /** Best guess for the intended term. Empty string if still unknown. */
    likely: string;
    /** Distinct transcript spellings of this one term. */
    heard: string[];
    /** Combined context for the term and its hearings. */
    notes: string;
  }
  
  export interface NewTerm {
    name: string;
    /** Short definition / why it matters. */
    notes: string[];
  }



    export type MergedSessionData = Omit<SessionChunkSummary, "misTranscriptions"> & {
        dedupedEntities: Record<string, EntityUpdate>;
        misTranscriptions: DedupedMisTranscription[];
    }
//#endregion

// Parse all summary-*.json files in summaries/<date> in order.
function loadAllSummaries(date: string): SessionChunkSummary[] {
    let hasNext = true;
    let summaries = [];
    let i = 0;
    while (hasNext) {
        const summaryPath = path.join(__dirname, '..', 'summaries', `${date}`, `summary-${i}.json`);
        if (fs.existsSync(summaryPath)) {
            let data: unknown;
            try {
                data = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
            } catch (error) {
                console.error(`Error parsing summary-${i}.json: ${error}`);
                hasNext = false;
                process.exit(1);
            }
            const problems = chunkSummaryProblems(data);
            if (problems.length > 0) {
                throw new Error(
                    `${summaryPath} is not a SessionChunkSummary:\n- ${problems.join("\n- ")}\nRegenerate this chunk.`,
                );
            }
            summaries.push(data);
            i++;

        } else {
            let next = i + 1;
            if (fs.existsSync(path.join(__dirname, '..', 'summaries', `${date}`, `summary-${next}.json`))) {
                i = next;
            } else {
                hasNext = false;
            }
        }
    }
    console.log(`Loaded ${summaries.length} summaries for ${date}`);
    return summaries;
}

export function generateSessionData(date: string): { summaries: SessionChunkSummary[] } {
    const summaries = loadAllSummaries(date);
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
                merged.entities[key] = value;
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

    const glossary = buildGlossary(flatMisTranscriptions);
    const glossaryBlock = glossary
        ? `Known mishearings in this transcript (heard → intended). Use the intended spelling wherever a misheard one appears:\n${glossary}\n`
        : "";

    const plotSectionsP = pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        The json blob below is every plot section from the chunk summaries, in session order.
        Merge them into one set of thematic plot sections for the whole session.

        Rules:
        - Combine sections that cover the same scene or thread, even when their titles differ. A scene that spans a chunk boundary appears twice: keep one copy.
        - Keep every distinct fact, decision, reveal, plan, and plot hook. Do not compress away detail to make the output shorter; only remove repetition.
        - When one section leaves a detail vague or unknown and another names it (for example "a town in Nyx" versus "Allenbu"), keep the specific version.
        - When later sections correct or resolve something earlier, keep the resolved version and drop the stale one.
        - Drop sections that only restate the session, such as an end-of-session DM recap, unless they add a fact found nowhere else.
        - When a character retells news to someone who missed it, state the facts once, where they were first revealed. At the retelling, only say who learned it and how they reacted.
        - Combining sections must never lose a detail. Before you drop a bullet as repeated, check that every fact in it, however small (a name mentioned in passing, a plan, a wish to go somewhere or meet someone), is already stated elsewhere. If not, move that fact into the bullet you keep.
        - Order sections in the order their events happened.
        ${glossaryBlock}
        The output should be json and only json following this interface
        \`\`\`typescript
        export interface PlotSection {
            /** Section heading; use "Overview" if the source had no thematic headers. */
            title: string;
            /** Flatten nested bullets into one string each (include sub-detail in the same string if needed). */
            bullets: string[];
        }
        export interface Output{
            plotSections: PlotSection[];
        }
        \`\`\`
        ${JSON.stringify(merged.plotSections, null, 4)}
    `, { timeout: 60_000, effort: "medium" }));

    const chronologicalEventsP = pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        The json blob below is the chronological event list from every chunk summary, concatenated in session order.

        Rules:
        - Keep the order. Do not reorder events.
        - Neighbouring chunks overlap, so the same event can appear at the end of one chunk and the start of the next. Keep one copy.
        - An event that genuinely happened twice (for example a secret told to one character and later retold to another) stays twice.
        - Keep each event to one sentence. Drop events that only describe table talk or a DM recap.
        ${glossaryBlock}
        The output should be json and only json following this interface
        \`\`\`typescript
        export interface Output {
            events: string[];
        }
        \`\`\`
        ${JSON.stringify(merged.chronologicalEvents, null, 4)}
    `, { timeout: 60_000, effort: "medium" }));

    const entitiesP = pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        The json blob below maps entity names to the updates every chunk summary reported for them.
        Keys may be different spellings of the same entity; combine those under the best spelling.

        Rules:
        - Combine entities that are the same person, place, item, or group. Keep the best-known spelling as the key.
        - Keep every distinct fact. Drop repeated facts, keeping the most specific wording.
        - Correct misheard names inside notes to their intended spelling. If a note only makes sense because of a mishearing and you cannot tell what was meant, drop it.
        - Drop an entity's open questions that its own notes, or another entity's notes, already answer.
        - Drop entities that have no useful information.
        ${glossaryBlock}
        The output should be json and only json following this interface
        \`\`\`typescript
        export interface EntityUpdate {
            /**
             * One-line prior context if the model restates known identity
             * (e.g. "Half-orc barbarian, party ambassador"). Empty string if none.
             */
            existing: string;

            /** Entity type that is being described **/
            entityType: 'Location' | 'NPC' | 'ITEM' | 'GROUP' | 'PLAYER' | 'CONCEPT' | 'OTHER';

            /** A description of the entity if it does not match an existing entityType option **/
            otherEntityType?: string;

            /**
             * Facts established or reinforced in this session.
             * Covers "New Information", "Updates", and "Confirmed Information".
             */
            notes: string[];

            /** Titles, roles, epithets gained or confirmed (e.g. "Child of the Tree"). */
            titles: string[];

            /** Personality, philosophy, motives stated this session. */
            personality: string[];

            /** Notable quotes or recurring themes attributed to this entity. */
            quotesThemes: string[];

            /** Unresolved questions specifically about this entity, still open at the end of the session. */
            openQuestions: string[];
        }

        export interface Output{
            entities: Record<string, EntityUpdate>;
        }
        \`\`\`

        ${JSON.stringify(merged.entities, null, 4)}
    `, { timeout: 60_000, effort: "medium" }));

    const termsP = pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        The json blob below is every new term reported by the chunk summaries.
        A new term is a concept, custom, piece of jargon, or setting detail worth adding to campaign notes.

        Rules:
        - Combine terms that are the same concept, including spelling variants and mishearings of one name (for example "Rita" and "Ritter").
        - Drop terms that are named people, places, items, or groups. Those are entities and are tracked separately. Entity names this session: ${JSON.stringify(Object.keys(merged.entities))}
        - Drop repeated notes, keeping the most important information.
        ${glossaryBlock}
        The output should be json and only json following this interface
        \`\`\`typescript
        export interface Term {
            /** The name of the term or concept, normalized if possible **/
            name: string;
            /** Short definition / why it matters. */
            notes: string[];
        }

        export interface Output{
            terms: Term[];
        }
        \`\`\`

        ${JSON.stringify(merged.newTerms, null, 4)}
    `, { timeout: 60_000, effort: "medium" }));

    const misTranscriptionsP = pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        This json blob is every mis-transcription reported from the chunk summaries of one session.
        Each row is one hearing: what the transcript said (heard), the best guess (likely, or "" if unknown), and why (notes).
        The same term was often reported more than once, with a different heard spelling and a repeated or conflicting note.

        Group rows that are the same intended term. Return one object per term, not one object per hearing.

        Rules:
        - Group by the intended term, not by the heard string. "Carlton", "Carl can", and "Carla Kid" with likely "Carlkin" are one group.
        - Treat likely values as the same term when they differ only by case, spacing, or punctuation.
        - If one row stuffed several terms into heard and likely with slashes (heard "horde room / Haven Horde", likely "hoard room / Haven Hold"), split them into separate groups. Pair each heard fragment with the likely fragment in the same position.
        - Move an unknown row into another group only when its heard string sounds like that group's likely term ("Karoka" sounds like "Kuroka"). A guess in a row's notes is not enough: "beastline" with notes "possibly beaverine" does not sound like "beaverine", so it stays unknown.
        - heard is the list of distinct transcript strings for that one term. Drop exact duplicates and drop the correct spelling itself. Keep meaningfully different spellings.
        - likely is the best spelling already present in the inputs. Use "" when the inputs never named one. Do not invent a correction.
        - notes is a single short string about the term (who or what it is). Drop repeated sentences. When guesses disagree, state the alternatives ("possibly X or Y").
        - Only keep names, places, game terms, and campaign jargon. Leave out misheard ordinary words and phrases, and rows that are not transcription issues.
        - likely must be the whole intended term, not a fragment or a plain English word. Heard "Holmaster" with likely "Master" is not useful: drop it unless the full term ("spymaster") is known.

        The output should be json and only json following this interface
        \`\`\`typescript
        export interface DedupedMisTranscription {
            /** Best guess for the intended term. Empty string if still unknown. */
            likely: string;
            /** Distinct transcript spellings of this one term. */
            heard: string[];
            /** Combined context for the term and its hearings. */
            notes: string;
        }

        export interface Output {
            misTranscriptions: DedupedMisTranscription[];
        }
        \`\`\`

        ${JSON.stringify(flatMisTranscriptions, null, 4)}
    `, { timeout: 90_000, effort: "medium" }));

    // Runs after the entity merge so it can also prune each entity's open
    // questions against the whole-session plot (the entity prompt never sees it).
    const openQuestionsP = entitiesP.then((entitiesRaw) => {
        const entityQuestions: Record<string, string[]> = {};
        for (const [name, entity] of Object.entries(parseEntities(entitiesRaw))) {
            if (entity.openQuestions?.length) entityQuestions[name] = entity.openQuestions;
        }
        return pool.run((ai) => ai.runJsonPrompt(`
        ${MERGE_PREAMBLE}
        Below are the session-level open questions every chunk summary reported, then each entity's open questions, then the plot of the whole session.
        Each chunk only saw part of the session, so many questions were answered later in the session.

        Rules (apply to both lists):
        - Drop questions the session plot answers, even partly. For example, "What is Moxie?" is answered if the plot says what Moxie is, and "Did Moxie come from the tomato field?" is answered if the plot says the timing rules it out.
        - Combine questions that ask the same thing in different words into one question.
        - Drop questions about table talk, rules, or the transcript itself (for example "How is this name spelled?").
        - Drop vague questions that would be true of any character, such as "What other secrets does Mikkel have?"
        - Keep the questions that still matter for the story going forward, phrased as one clear sentence each.
        - In entityOpenQuestions, return every entity name given below, exactly as given, with [] when none of its questions survive.
        ${glossaryBlock}
        The output should be json and only json following this interface
        \`\`\`typescript
        export interface Output {
            openQuestions: string[];
            entityOpenQuestions: Record<string, string[]>;
        }
        \`\`\`

        Session open questions:
        ${JSON.stringify(merged.openQuestions, null, 4)}

        Entity open questions:
        ${JSON.stringify(entityQuestions, null, 4)}

        Session plot:
        ${JSON.stringify(merged.plotSections, null, 4)}
    `, { timeout: 60_000, effort: "medium" }));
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

/** Shared opening for every merge prompt. */
const MERGE_PREAMBLE = `
        You are merging the output of a D&D session summarizer. The session transcript was split into chunks and each chunk was summarized separately.
        Write the result as campaign notes about the session. Never mention chunks, rows, inputs, batches, summaries, or the merge itself.
        Keep only what happens in the game world. Drop out-of-character details: which players were absent, real-world dates, the DM's notes or prep, rules talk, and fourth-wall jokes.
`;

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
