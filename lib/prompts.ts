import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

/**
 * Prompt templates live in prompts/<phase>/<name>.prompt.toml, with their
 * inputs declared in <name>.inputs.toml next to them. See prompts/README.md.
 */
export const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts");

export interface PromptInput {
  name: string;
  description: string;
  /** Set when the input comes from an imported prompt rather than this prompt's inputs file. */
  importedFrom?: string;
}

/** Parts after loading. Import parts are already flattened into these. */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "placeholder"; name: string };

const OUTPUTS = ["json", "prose", "fragment"] as const;

export interface PromptTemplate {
  /** Path under the prompts folder without the suffix, e.g. "summarize/shape-retry". */
  name: string;
  description: string;
  /** json / prose: sent with runJsonPrompt / runProsePrompt. fragment: only imported or rendered into other prompts. */
  output: (typeof OUTPUTS)[number];
  /** This prompt's inputs followed by those of the prompts it imports. */
  inputs: PromptInput[];
  parts: PromptPart[];
}

const cache = new Map<string, PromptTemplate>();

function readToml(file: string): Record<string, unknown> {
  try {
    return parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Cannot read prompt file ${file}: ${(error as Error).message}`);
  }
}

function asTables(value: unknown, where: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${where} needs at least one entry`);
  }
  return value as Record<string, unknown>[];
}

function parseInputs(file: string): Pick<PromptTemplate, "description" | "output" | "inputs"> {
  const data = readToml(file);
  const header = (data.prompt ?? {}) as Record<string, unknown>;
  const output = (header.output ?? "json") as PromptTemplate["output"];
  if (!OUTPUTS.includes(output)) {
    throw new Error(`${file}: [prompt] output must be one of ${OUTPUTS.join(", ")}, got ${JSON.stringify(output)}`);
  }
  // A prompt may take no inputs, so [[input]] is optional.
  const rows = data.input === undefined ? [] : asTables(data.input, `${file} [[input]]`);
  const inputs: PromptInput[] = [];
  for (const [i, row] of rows.entries()) {
    if (typeof row.name !== "string" || row.name === "") {
      throw new Error(`${file}: [[input]] #${i + 1} has no name`);
    }
    if (inputs.some((input) => input.name === row.name)) {
      throw new Error(`${file}: input ${row.name} is declared twice`);
    }
    inputs.push({ name: row.name, description: typeof row.description === "string" ? row.description : "" });
  }
  return {
    description: typeof header.description === "string" ? header.description : "",
    output,
    inputs,
  };
}

/**
 * Parse a prompt file, flattening import parts into the imported prompt's
 * parts. Returns the parts and the inputs the imports bring in.
 */
function parseParts(
  file: string,
  ownInputs: PromptInput[],
  importPrompt: (name: string) => PromptTemplate,
): { parts: PromptPart[]; inputs: PromptInput[] } {
  const inputs = [...ownInputs];
  const parts: PromptPart[] = [];
  const placeholders: { name: unknown; where: string }[] = [];
  for (const [i, row] of asTables(readToml(file).promptPart, `${file} [[promptPart]]`).entries()) {
    const where = `${file}: [[promptPart]] #${i + 1}`;
    if (row.type === "text") {
      if (typeof row.text !== "string") throw new Error(`${where} has no text`);
      parts.push({ type: "text", text: row.text });
    } else if (row.type === "placeholder") {
      placeholders.push({ name: row.name, where });
      parts.push({ type: "placeholder", name: row.name as string });
    } else if (row.type === "import") {
      if (typeof row.prompt !== "string" || row.prompt === "") throw new Error(`${where} has no prompt to import`);
      const imported = importPrompt(row.prompt);
      parts.push(...imported.parts);
      for (const input of imported.inputs) {
        // Same name in both prompts: one value fills both.
        if (!inputs.some((known) => known.name === input.name)) {
          inputs.push({ ...input, importedFrom: input.importedFrom ?? imported.name });
        }
      }
    } else {
      throw new Error(`${where} has type ${JSON.stringify(row.type)}; expected "text", "placeholder" or "import"`);
    }
  }
  // Checked after the loop so a placeholder may also use an imported prompt's input.
  const declared = new Set(inputs.map((input) => input.name));
  for (const { name, where } of placeholders) {
    if (typeof name !== "string" || !declared.has(name)) {
      throw new Error(`${where} uses ${JSON.stringify(name)}, which is not an input in the inputs file`);
    }
  }
  return { parts, inputs };
}

function loadPromptFrom(name: string, dir: string, importing: string[]): PromptTemplate {
  if (importing.includes(name)) {
    throw new Error(`Prompt import cycle: ${[...importing, name].join(" → ")}`);
  }
  const key = path.join(dir, name);
  const cached = cache.get(key);
  if (cached) return cached;
  const meta = parseInputs(`${key}.inputs.toml`);
  const { parts, inputs } = parseParts(`${key}.prompt.toml`, meta.inputs, (imported) =>
    loadPromptFrom(imported, dir, [...importing, name]),
  );
  const template: PromptTemplate = { name, ...meta, inputs, parts };
  cache.set(key, template);
  return template;
}

/** Load and check a prompt template, e.g. loadPrompt("summarize/shape-retry"). */
export function loadPrompt(name: string, dir = PROMPTS_DIR): PromptTemplate {
  return loadPromptFrom(name, dir, []);
}

/**
 * Render a prompt: its parts in order (imports flattened), placeholders
 * swapped for the given strings. Every input, including those of imported
 * prompts, must be given, and nothing else.
 */
export function renderPrompt(name: string, values: Record<string, string> = {}, dir = PROMPTS_DIR): string {
  const template = loadPrompt(name, dir);
  const declared = new Set(template.inputs.map((input) => input.name));
  const missing = [...declared].filter((input) => typeof values[input] !== "string");
  if (missing.length > 0) throw new Error(`Prompt ${name} is missing input(s): ${missing.join(", ")}`);
  const unknown = Object.keys(values).filter((input) => !declared.has(input));
  if (unknown.length > 0) throw new Error(`Prompt ${name} has no input(s) named: ${unknown.join(", ")}`);
  return template.parts.map((part) => (part.type === "text" ? part.text : values[part.name])).join("");
}
