import fs from "fs/promises";
import path from "path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { AiClient, AiPool } from "./ai.js";
import { withAiPool } from "./ai.js";
import { stripProcessPreamble } from "./ai/response-text.js";
import { isDirectRun } from "./is-main.ts";
import { campaignPath, campaignRelative, vaultDataDir } from "./paths.ts";
import { renderPrompt } from "./prompts.ts";
import { unionTags, validateEntityTags } from "./entity-tags.ts";
import {
    entityJsonFilename,
    entityMarkdownFilename,
    loadEntityFiles,
    normalizeEntityType,
    saveEntity,
    withNormalizedAliases,
    type EntityData,
    type EntityType,
    type LoadedEntity,
} from "./vault-data.ts";

const DESCRIPTION_MAX_CHARS = 240;
export interface DuplicateEntityRef {
    path: string;
    name: string;
    type: string;
}

export interface DuplicateGroup {
    entities: DuplicateEntityRef[];
    /** Likelihood these records are the same entity, 0–100. */
    confidence: number;
    /** Why they look like the same thing (shorter vs longer name, overlapping description, etc.). */
    reason: string;
    /** Preferred name if they were merged. */
    suggestedCanonicalName?: string;
    /** Preferred JSON path to keep if they were merged. */
    suggestedCanonicalPath?: string;
}

export interface DedupResult {
    duplicates: DuplicateGroup[];
}

export interface ApprovedMerge {
    paths: string[];
    canonicalName: string;
    canonicalType: EntityType;
}

function cell(value: string): string {
    return value
        .replaceAll("|", "/")
        .replaceAll(/[\r\n]+/g, " ")
        .replaceAll(/\s+/g, " ")
        .trim();
}

function clipDescription(description: string): string {
    const cleaned = cell(description.replace(/^Edit\s*/i, ""));
    if (cleaned.length <= DESCRIPTION_MAX_CHARS) return cleaned;
    return `${cleaned.slice(0, DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`;
}

function typeLabel(type: string): string {
    return (type || "OTHER").toUpperCase();
}

export function buildEntityTable(loaded: LoadedEntity[]): string {
    const sorted = [...loaded].sort((a, b) => {
        const typeCmp = typeLabel(a.entity.type).localeCompare(typeLabel(b.entity.type));
        if (typeCmp !== 0) return typeCmp;
        return a.entity.name.localeCompare(b.entity.name);
    });

    const rows = [
        "| Path | Name | Aliases | Type | Description |",
        "| --- | --- | --- | --- | --- |",
    ];
    for (const { filepath, entity } of sorted) {
        const aliases = entity.aliases?.length ? entity.aliases.join("; ") : "";
        rows.push(
            `| ${cell(campaignRelative(filepath))} | ${cell(entity.name)} | ${cell(aliases)} | ${cell(typeLabel(entity.type))} | ${clipDescription(entity.description ?? "")} |`,
        );
    }
    return rows.join("\n");
}

function asString(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function asConfidence(value: unknown): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return 0;
    const scaled = n > 0 && n <= 1 ? n * 100 : n;
    return Math.max(0, Math.min(100, Math.round(scaled)));
}

function parseDuplicateGroup(raw: unknown, knownPaths: Set<string>): DuplicateGroup | null {
    if (!raw || typeof raw !== "object") return null;
    const group = raw as Record<string, unknown>;
    const entitiesRaw = Array.isArray(group.entities) ? group.entities : [];
    const entities: DuplicateEntityRef[] = [];
    for (const item of entitiesRaw) {
        if (!item || typeof item !== "object") continue;
        const ref = item as Record<string, unknown>;
        const entityPath = asString(ref.path);
        if (!entityPath) continue;
        entities.push({
            path: entityPath,
            name: asString(ref.name),
            type: asString(ref.type),
        });
    }
    if (entities.length < 2) return null;

    const unknown = entities.filter((entity) => !knownPaths.has(entity.path));
    if (unknown.length > 0) {
        console.warn(
            `[dedup] Skipping group with unknown path(s): ${unknown.map((entity) => entity.path).join(", ")}`,
        );
        return null;
    }

    return {
        entities,
        confidence: asConfidence(group.confidence),
        reason: asString(group.reason),
        suggestedCanonicalName: asString(group.suggestedCanonicalName) || undefined,
        suggestedCanonicalPath: asString(group.suggestedCanonicalPath) || undefined,
    };
}

export function parseDedupResult(raw: string, knownPaths: Set<string>): DedupResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`dedup response was not valid JSON:\n${raw}`);
    }

    const root =
        parsed && typeof parsed === "object" && Array.isArray((parsed as { duplicates?: unknown }).duplicates)
            ? (parsed as { duplicates: unknown[] })
            : Array.isArray(parsed)
              ? { duplicates: parsed }
              : { duplicates: [] };

    const duplicates = root.duplicates
        .map((group) => parseDuplicateGroup(group, knownPaths))
        .filter((group): group is DuplicateGroup => group !== null)
        .sort((a, b) => b.confidence - a.confidence);

    return { duplicates };
}

/** Text: prompts/dedup/find-duplicates.prompt.toml. */
export function buildDedupPrompt(table: string, entityCount: number): string {
    return renderPrompt("dedup/find-duplicates", { entityCount: String(entityCount), entityTable: table });
}

export function formatDuplicateGroup(group: DuplicateGroup, index: number): string {
    const lines: string[] = [];
    const names = group.entities.map((entity) => entity.name || entity.path).join("  ≈  ");
    lines.push(`${index + 1}. ${group.confidence}%  ${names}`);
    for (const entity of group.entities) {
        const type = entity.type ? ` [${entity.type}]` : "";
        lines.push(`   - ${entity.path}${type}${entity.name ? `  (${entity.name})` : ""}`);
    }
    if (group.reason) {
        lines.push(`   reason: ${group.reason}`);
    }
    if (group.suggestedCanonicalName || group.suggestedCanonicalPath) {
        const keep = [group.suggestedCanonicalName, group.suggestedCanonicalPath].filter(Boolean).join(" — ");
        lines.push(`   suggested keep: ${keep}`);
    }
    return lines.join("\n");
}

export function formatDedupReport(result: DedupResult): string {
    const lines: string[] = [];
    if (result.duplicates.length === 0) {
        lines.push("No likely duplicate entities found.");
        return lines.join("\n");
    }

    lines.push(`Likely duplicate entities (${result.duplicates.length} group${result.duplicates.length === 1 ? "" : "s"}):`);
    lines.push("");

    result.duplicates.forEach((group, index) => {
        lines.push(formatDuplicateGroup(group, index));
        lines.push("");
    });

    lines.push("JSON:");
    lines.push(JSON.stringify(result, null, 2));
    return lines.join("\n");
}

export async function findDuplicateEntities(
    ai: AiClient,
    vaultDataFolder = vaultDataDir(),
): Promise<DedupResult> {
    const loaded = await loadEntityFiles(vaultDataFolder);
    if (loaded.length === 0) {
        console.log("[dedup] No entity files found");
        return { duplicates: [] };
    }

    const table = buildEntityTable(loaded);
    // The table shows campaign-relative paths, so the AI answers with those.
    const knownPaths = new Set(loaded.map((item) => campaignRelative(item.filepath)));
    console.log(`[dedup] Asking Cursor to review ${loaded.length} entities...`);

    await ai.resetConversation();
    const raw = await ai.runJsonPrompt(buildDedupPrompt(table, loaded.length), {
        timeout: 60_000,
        effort: "medium",
    });
    return parseDedupResult(raw, knownPaths);
}

export async function previewEntityTable(vaultDataFolder = vaultDataDir()): Promise<string> {
    const loaded = await loadEntityFiles(vaultDataFolder);
    const table = buildEntityTable(loaded);
    return `Would send ${loaded.length} entit${loaded.length === 1 ? "y" : "ies"} to Cursor:\n\n${table}`;
}

function longestName(names: string[]): string {
    return [...names].sort((a, b) => b.length - a.length || a.localeCompare(b))[0] ?? "";
}

function suggestedCanonicalName(group: DuplicateGroup): string {
    if (group.suggestedCanonicalName) return group.suggestedCanonicalName;
    return longestName(group.entities.map((entity) => entity.name).filter(Boolean));
}

function suggestedCanonicalType(group: DuplicateGroup): EntityType {
    if (group.suggestedCanonicalPath) {
        const match = group.entities.find((entity) => entity.path === group.suggestedCanonicalPath);
        if (match?.type) {
            try {
                return normalizeEntityType(match.type);
            } catch {
                // fall through
            }
        }
    }
    const types = group.entities.map((entity) => {
        try {
            return normalizeEntityType(entity.type || "OTHER");
        } catch {
            return "OTHER" as EntityType;
        }
    });
    return types[0] ?? "OTHER";
}

function uniqueStrings(values: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
        const trimmed = value.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

export async function reviewDuplicateGroups(
    groups: DuplicateGroup[],
): Promise<ApprovedMerge[]> {
    if (groups.length === 0) return [];

    const rl = readline.createInterface({ input, output });
    const approved: ApprovedMerge[] = [];

    try {
        for (let i = 0; i < groups.length; i++) {
            const group = groups[i];
            console.log("");
            console.log(formatDuplicateGroup(group, i));
            console.log(`(${i + 1}/${groups.length})`);

            const answer = (await rl.question("Dedup this group? [y/n/q] ")).trim().toLowerCase();
            if (answer === "q" || answer === "quit") {
                console.log("[dedup] Quit — no further groups will be merged.");
                break;
            }
            if (answer !== "y" && answer !== "yes") {
                console.log("[dedup] Skipped.");
                continue;
            }

            const nameDefault = suggestedCanonicalName(group);
            const nameAnswer = (await rl.question(`Canonical name [${nameDefault}]: `)).trim();
            const canonicalName = nameAnswer || nameDefault;
            if (!canonicalName) {
                console.log("[dedup] No canonical name; skipping group.");
                continue;
            }

            const distinctTypes = uniqueStrings(
                group.entities.map((entity) => typeLabel(entity.type || "OTHER")),
            );
            let canonicalType = suggestedCanonicalType(group);
            if (distinctTypes.length > 1) {
                console.log(
                    `[dedup] Types differ: ${distinctTypes.join(", ")}. Filename uses type--name.`,
                );
                const typeAnswer = (
                    await rl.question(`Canonical type [${canonicalType}]: `)
                ).trim();
                if (typeAnswer) {
                    try {
                        canonicalType = normalizeEntityType(typeAnswer);
                    } catch (error) {
                        console.log(error instanceof Error ? error.message : error);
                        console.log("[dedup] Invalid type; skipping group.");
                        continue;
                    }
                }
            }

            approved.push({
                paths: group.entities.map((entity) => campaignPath(entity.path)),
                canonicalName,
                canonicalType,
            });
            console.log(
                `[dedup] Queued merge → ${canonicalType} "${canonicalName}" (${approved.length} pending)`,
            );
        }
    } finally {
        rl.close();
    }

    return approved;
}

function collectAliases(members: EntityData[], canonicalName: string): string[] {
    const aliases: string[] = [];
    for (const member of members) {
        if (member.name !== canonicalName) aliases.push(member.name);
        for (const alias of member.aliases ?? []) {
            if (alias !== canonicalName) aliases.push(alias);
        }
    }
    return uniqueStrings(aliases);
}

function earliestIso(...values: string[]): string {
    const valid = values.filter(Boolean).sort();
    return valid[0] ?? new Date().toISOString();
}

/** Text: prompts/dedup/merge-entities.prompt.toml. */
export function buildMergePrompt(
    members: EntityData[],
    merge: ApprovedMerge,
    aliases: string[],
): string {
    return renderPrompt("dedup/merge-entities", {
        canonicalName: JSON.stringify(merge.canonicalName),
        canonicalType: JSON.stringify(merge.canonicalType),
        aliases: JSON.stringify(aliases),
        sourceEntities: JSON.stringify(members, null, 2),
    });
}

function parseMergedEntity(raw: string): Partial<EntityData> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`merge response was not valid JSON:\n${raw}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`merge response must be an EntityData object:\n${raw}`);
    }
    return parsed as Partial<EntityData>;
}

function stampMergedEntity(
    ai: Partial<EntityData>,
    merge: ApprovedMerge,
    members: EntityData[],
    aliases: string[],
): EntityData {
    const validated = validateEntityTags(
        unionTags(
            members.flatMap((member) => member.tags ?? []),
            ai.tags ?? [],
        ),
        { entityName: merge.canonicalName },
    );

    const openQuestions = uniqueStrings([
        ...members.flatMap((member) => member.openQuestions ?? []),
        ...(Array.isArray(ai.openQuestions) ? ai.openQuestions.filter((q): q is string => typeof q === "string") : []),
    ]);

    const linkTargets = uniqueStrings([
        ...members.flatMap((member) => member.linkTargets ?? []),
        ...(Array.isArray(ai.linkTargets) ? ai.linkTargets.filter((t): t is string => typeof t === "string") : []),
    ]);

    const stamped: EntityData = {
        name: merge.canonicalName,
        type: merge.canonicalType,
        aliases,
        normalizedAliases: [],
        tags: validated.tags,
        slug: stripProcessPreamble(asString(ai.slug) || longestName(members.map((m) => m.slug).filter(Boolean)) || merge.canonicalName),
        description: stripProcessPreamble(asString(ai.description) || members.map((m) => m.description).filter(Boolean).join(" ")),
        filename: entityMarkdownFilename({
            name: merge.canonicalName,
            type: merge.canonicalType,
        }),
        log: Array.isArray(ai.log) && ai.log.length > 0
            ? ai.log
                .filter((entry): entry is EntityData["log"][number] =>
                    Boolean(entry && typeof entry === "object" && typeof (entry as { date?: unknown }).date === "string"),
                )
                .map((entry) => ({
                    date: entry.date,
                    summary: typeof entry.summary === "string" ? stripProcessPreamble(entry.summary) : "",
                    notes: Array.isArray(entry.notes)
                        ? uniqueStrings(entry.notes.filter((n): n is string => typeof n === "string"))
                        : [],
                }))
                .sort((a, b) => a.date.localeCompare(b.date))
            : mergeLogsLocally(members),
        openQuestions,
        linkTargets,
        createdAt: earliestIso(...members.map((m) => m.createdAt)),
        updatedAt: new Date().toISOString(),
    };
    const markerSeen = new Set<string>();
    const marker = members.flatMap((member) => member.marker ?? []).filter((pin) => {
        const key = `${pin.mapName}\0${pin.coordinates}`;
        if (markerSeen.has(key)) return false;
        markerSeen.add(key);
        return true;
    });
    if (marker.length) stamped.marker = marker;
    return withNormalizedAliases(stamped);
}

function mergeLogsLocally(members: EntityData[]): EntityData["log"] {
    const byDate = new Map<string, { summary: string; notes: string[] }>();
    for (const member of members) {
        for (const entry of member.log ?? []) {
            const existing = byDate.get(entry.date);
            if (!existing) {
                byDate.set(entry.date, {
                    summary: entry.summary || "",
                    notes: [...(entry.notes ?? [])],
                });
            } else {
                if (entry.summary && !existing.summary.includes(entry.summary)) {
                    existing.summary = [existing.summary, entry.summary].filter(Boolean).join(" ");
                }
                existing.notes = uniqueStrings([...existing.notes, ...(entry.notes ?? [])]);
            }
        }
    }
    return [...byDate.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, value]) => ({ date, summary: value.summary, notes: value.notes }));
}

async function loadEntityAtPath(filepath: string): Promise<EntityData | null> {
    try {
        return JSON.parse(await fs.readFile(filepath, "utf8")) as EntityData;
    } catch {
        return null;
    }
}

export async function applyApprovedMerges(
    pool: AiPool | null,
    approved: ApprovedMerge[],
    vaultDataFolder = vaultDataDir(),
    options: { dryRun?: boolean } = {},
): Promise<void> {
    if (approved.length === 0) {
        console.log("[dedup] No merges approved.");
        return;
    }

    /** Paths that were deleted or renamed → current surviving path. */
    const pathRemap = new Map<string, string>();
    const resolvePath = (filepath: string): string => {
        let current = filepath;
        const seen = new Set<string>();
        while (pathRemap.has(current) && !seen.has(current)) {
            seen.add(current);
            current = pathRemap.get(current)!;
        }
        return current;
    };

    for (let i = 0; i < approved.length; i++) {
        const merge = approved[i];
        const resolvedPaths = uniqueStrings(merge.paths.map(resolvePath));
        if (resolvedPaths.length < 2) {
            console.log(
                `[dedup] Skipping merge ${i + 1}/${approved.length} — fewer than 2 remaining files after earlier merges`,
            );
            continue;
        }

        const members: EntityData[] = [];
        const memberPaths: string[] = [];
        for (const filepath of resolvedPaths) {
            const entity = await loadEntityAtPath(filepath);
            if (!entity) {
                console.warn(`[dedup] Missing file ${filepath}; skipping that member`);
                continue;
            }
            members.push(entity);
            memberPaths.push(filepath);
        }
        if (members.length < 2) {
            console.log(
                `[dedup] Skipping merge ${i + 1}/${approved.length} — could not load enough members`,
            );
            continue;
        }

        const aliases = collectAliases(members, merge.canonicalName);
        console.log(
            `[dedup] Merging ${members.map((m) => m.name).join(" + ")} → ${merge.canonicalType} "${merge.canonicalName}"`,
        );

        if (options.dryRun) {
            const keepPath = path.join(
                vaultDataFolder,
                entityJsonFilename({ name: merge.canonicalName, type: merge.canonicalType }),
            );
            console.log(`[dedup] dry-run would write ${keepPath}`);
            console.log(`[dedup] dry-run aliases: ${aliases.join("; ") || "(none)"}`);
            for (const filepath of memberPaths) {
                if (path.resolve(filepath) !== path.resolve(keepPath)) {
                    console.log(`[dedup] dry-run would delete ${filepath}`);
                }
            }
            continue;
        }

        if (!pool) {
            throw new Error("applyApprovedMerges requires an AI pool when not dry-running");
        }
        await pool.run(async (ai) => {
            const raw = await ai.runJsonPrompt(buildMergePrompt(members, merge, aliases), {
                timeout: 60_000,
                effort: "medium",
            });
            const stamped = stampMergedEntity(parseMergedEntity(raw), merge, members, aliases);
            const keepPath = await saveEntity(vaultDataFolder, stamped);

            for (const filepath of memberPaths) {
                if (path.resolve(filepath) === path.resolve(keepPath)) continue;
                try {
                    await fs.unlink(filepath);
                    console.log(`[dedup] Deleted ${filepath}`);
                    pathRemap.set(filepath, keepPath);
                } catch (error) {
                    console.warn(
                        `[dedup] Could not delete ${filepath}: ${error instanceof Error ? error.message : error}`,
                    );
                }
            }
            for (const filepath of memberPaths) {
                pathRemap.set(filepath, keepPath);
            }
        });
    }
}

export async function runInteractiveDedup(
    options: { dryRun?: boolean; vaultDataFolder?: string } = {},
): Promise<void> {
    const vaultDataFolder = options.vaultDataFolder ?? vaultDataDir();
    if (!input.isTTY || !output.isTTY) {
        throw new Error(
            "dedup --interactive requires a TTY (interactive terminal). Run it in a terminal, not a pipe.",
        );
    }

    let result: DedupResult;
    try {
        result = await withAiPool((pool) => pool.run((ai) => findDuplicateEntities(ai, vaultDataFolder)));
    } catch (error) {
        throw error;
    }

    console.log(formatDedupReport(result));
    if (result.duplicates.length === 0) return;

    const approved = await reviewDuplicateGroups(result.duplicates);
    if (approved.length === 0) {
        console.log("[dedup] No merges approved.");
        return;
    }

    console.log(`[dedup] ${approved.length} group(s) approved for merge.`);
    if (options.dryRun) {
        console.log("[dedup] dry-run: skipping Cursor merge and file writes.");
        await applyApprovedMerges(
            null,
            approved,
            vaultDataFolder,
            { dryRun: true },
        );
        return;
    }

    await withAiPool(async (pool) => {
        await applyApprovedMerges(pool, approved, vaultDataFolder);
    });
    console.log("[dedup] Interactive dedup complete.");
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const interactive = process.argv.includes("--interactive");
    if (interactive) {
        await runInteractiveDedup({ dryRun });
        return;
    }
    if (dryRun) {
        console.log(await previewEntityTable());
        return;
    }
    await withAiPool(async (pool) => {
        const result = await pool.run((ai) => findDuplicateEntities(ai));
        console.log(formatDedupReport(result));
    });
}

if (isDirectRun(import.meta.url)) {
    main();
}
