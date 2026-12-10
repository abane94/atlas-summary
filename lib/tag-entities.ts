import type { AiClient } from "./ai.js";
import { withAiPool } from "./ai.js";
import { isDirectRun } from "./is-main.ts";
import { campaignPath, campaignRelative, vaultDataDir } from "./paths.ts";
import { renderPrompt } from "./prompts.ts";
import {
    closedTagsList,
    mergeSuggestedTags,
    parseSuggestedTags,
    validateEntityTags,
    type SuggestedTag,
} from "./entity-tags.ts";
import {
    loadEntityFiles,
    type LoadedEntity,
} from "./vault-data.ts";
import fs from "fs/promises";
import path from "path";

const DESCRIPTION_MAX_CHARS = 240;
export interface EntityTagAssignment {
    path: string;
    name: string;
    tags: string[];
}

export interface TagsBackfillResult {
    assignments: EntityTagAssignment[];
    suggestedTags: SuggestedTag[];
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

export function buildTagsEntityTable(loaded: LoadedEntity[]): string {
    const sorted = [...loaded].sort((a, b) => {
        const typeCmp = typeLabel(a.entity.type).localeCompare(typeLabel(b.entity.type));
        if (typeCmp !== 0) return typeCmp;
        return a.entity.name.localeCompare(b.entity.name);
    });

    const rows = [
        "| Path | Name | Type | Current Tags | Description |",
        "| --- | --- | --- | --- | --- |",
    ];
    for (const { filepath, entity } of sorted) {
        const tags = entity.tags?.length ? entity.tags.join("; ") : "";
        rows.push(
            `| ${cell(campaignRelative(filepath))} | ${cell(entity.name)} | ${cell(typeLabel(entity.type))} | ${cell(tags)} | ${clipDescription(entity.description ?? "")} |`,
        );
    }
    return rows.join("\n");
}

/** Text: prompts/tags/backfill.prompt.toml (imports shared/tag-catalog). */
export function buildTagsBackfillPrompt(table: string, entityCount: number): string {
    return renderPrompt("tags/backfill", {
        entityCount: String(entityCount),
        entityTable: table,
        closedTags: closedTagsList(),
    });
}

export function parseTagsBackfillResult(
    raw: string,
    knownPaths: Set<string>,
): TagsBackfillResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`tags backfill response was not valid JSON:\n${raw}`);
    }

    const root =
        parsed && typeof parsed === "object"
            ? (parsed as { assignments?: unknown; suggestedTags?: unknown })
            : {};

    const assignmentsRaw = Array.isArray(root.assignments) ? root.assignments : [];
    const assignments: EntityTagAssignment[] = [];
    const implicit: SuggestedTag[] = [];

    for (const item of assignmentsRaw) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const entityPath = typeof row.path === "string" ? row.path.trim() : "";
        if (!entityPath) continue;
        if (!knownPaths.has(entityPath)) {
            console.warn(`[tags] Skipping unknown path: ${entityPath}`);
            continue;
        }
        const name = typeof row.name === "string" ? row.name.trim() : "";
        const validated = validateEntityTags(row.tags, { entityName: name });
        assignments.push({
            path: entityPath,
            name,
            tags: validated.tags,
        });
        implicit.push(...validated.implicitSuggestions);
    }

    const suggestedTags = mergeSuggestedTags(
        parseSuggestedTags(root.suggestedTags),
        implicit,
    );

    return { assignments, suggestedTags };
}

export function formatTagsBackfillReport(result: TagsBackfillResult): string {
    const lines: string[] = [];
    lines.push(
        `Tag assignments: ${result.assignments.length} entit${result.assignments.length === 1 ? "y" : "ies"}`,
    );
    lines.push("");
    for (const assignment of result.assignments) {
        const tags = assignment.tags.length ? assignment.tags.join(", ") : "(none)";
        lines.push(`- ${assignment.name || assignment.path}: ${tags}`);
        lines.push(`  ${assignment.path}`);
    }
    if (result.suggestedTags.length > 0) {
        lines.push("");
        lines.push(`Catalog suggestions (${result.suggestedTags.length}):`);
        for (const suggestion of result.suggestedTags) {
            lines.push(
                `- ${suggestion.tag}: ${suggestion.reason || "(no reason)"}` +
                    (suggestion.exampleEntities.length
                        ? ` [${suggestion.exampleEntities.slice(0, 5).join(", ")}]`
                        : ""),
            );
        }
    }
    lines.push("");
    lines.push("JSON:");
    lines.push(JSON.stringify(result, null, 2));
    return lines.join("\n");
}

async function persistTagSuggestionsFile(
    vaultDataFolder: string,
    incoming: SuggestedTag[],
): Promise<void> {
    if (incoming.length === 0) return;
    const filepath = path.join(vaultDataFolder, "tag-suggestions.json");
    let existing: SuggestedTag[] = [];
    try {
        const raw = JSON.parse(await fs.readFile(filepath, "utf8")) as {
            suggestions?: unknown;
        };
        existing = parseSuggestedTags(raw.suggestions ?? raw);
    } catch {
        existing = [];
    }
    const merged = mergeSuggestedTags(existing, incoming);
    await fs.writeFile(
        filepath,
        JSON.stringify(
            {
                updatedAt: new Date().toISOString(),
                suggestions: merged,
            },
            null,
            2,
        ),
    );
    console.log(`[tags] Wrote ${merged.length} suggestion(s) to ${filepath}`);
}

export async function applyTagsBackfill(
    result: TagsBackfillResult,
    loaded: LoadedEntity[],
    vaultDataFolder: string,
): Promise<{ updated: number; skipped: number }> {
    // Assignment paths are campaign-relative (as shown in the table) or absolute.
    const byPath = new Map(loaded.map((item) => [path.resolve(item.filepath), item]));
    let updated = 0;
    let skipped = 0;

    for (const assignment of result.assignments) {
        const loadedEntity = byPath.get(campaignPath(assignment.path));
        if (!loadedEntity) {
            skipped++;
            continue;
        }
        const nextTags = validateEntityTags(assignment.tags, {
            entityName: assignment.name || loadedEntity.entity.name,
        }).tags;
        const prev = [...(loadedEntity.entity.tags ?? [])].sort().join("\0");
        const next = [...nextTags].sort().join("\0");
        if (prev === next) {
            skipped++;
            continue;
        }
        loadedEntity.entity.tags = nextTags;
        loadedEntity.entity.updatedAt = new Date().toISOString();
        await fs.writeFile(
            loadedEntity.filepath,
            JSON.stringify(loadedEntity.entity, null, 2),
        );
        updated++;
        console.log(
            `[tags] Updated ${loadedEntity.entity.name}: [${nextTags.join(", ")}]`,
        );
    }

    await persistTagSuggestionsFile(vaultDataFolder, result.suggestedTags);
    return { updated, skipped };
}

export async function backfillEntityTags(
    ai: AiClient,
    vaultDataFolder = vaultDataDir(),
): Promise<TagsBackfillResult> {
    const loaded = await loadEntityFiles(vaultDataFolder);
    if (loaded.length === 0) {
        console.log("[tags] No entity files found");
        return { assignments: [], suggestedTags: [] };
    }

    const table = buildTagsEntityTable(loaded);
    // The table shows campaign-relative paths, so the AI answers with those.
    const knownPaths = new Set(loaded.map((item) => campaignRelative(item.filepath)));
    console.log(`[tags] Asking Cursor to tag ${loaded.length} entities...`);

    await ai.resetConversation();
    const raw = await ai.runJsonPrompt(buildTagsBackfillPrompt(table, loaded.length), {
        timeout: 90_000,
        effort: "low",
    });
    const result = parseTagsBackfillResult(raw, knownPaths);
    const { updated, skipped } = await applyTagsBackfill(result, loaded, vaultDataFolder);
    console.log(`[tags] Wrote tags to ${updated} file(s), skipped ${skipped}`);
    return result;
}

export async function previewTagsEntityTable(vaultDataFolder = vaultDataDir()): Promise<string> {
    const loaded = await loadEntityFiles(vaultDataFolder);
    const table = buildTagsEntityTable(loaded);
    return `Would send ${loaded.length} entit${loaded.length === 1 ? "y" : "ies"} to Cursor for tagging:\n\n${table}`;
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    if (dryRun) {
        console.log(await previewTagsEntityTable());
        return;
    }
    await withAiPool(async (pool) => {
        const result = await pool.run((ai) => backfillEntityTags(ai));
        console.log(formatTagsBackfillReport(result));
    });
}

if (isDirectRun(import.meta.url)) {
    main();
}
