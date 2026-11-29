/**
 * Pipeline settings: one registry, read at use time.
 *
 * Each setting has a name used in code (`chunkSize`), an env var (`CHUNK_SIZE`),
 * a default, and a parser that validates the raw string. Precedence:
 *
 *   --set NAME=value on the command line  >  shell env / .env  >  default
 *
 * To add a setting: add an entry to SETTINGS, then read it with
 * `setting("name")` where it is used. It shows up in `npm start -- config`
 * and in the usage summary automatically.
 */

type Parser<T> = (raw: string, env: string) => T;

interface SettingDef<T> {
  env: string;
  default: T;
  description: string;
  parse: Parser<T>;
}

const positiveInt: Parser<number> = (raw, env) => {
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${env} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
};

const define = <T>(def: SettingDef<T>) => def;

export const SETTINGS = {
  chunkSize: define({
    env: "CHUNK_SIZE",
    default: 100,
    description:
      "Max transcript messages per summarize chunk. Chunks are evened out, so none is tiny. " +
      "At or above the session's message count the transcript is one chunk, and merge runs without AI.",
    parse: positiveInt,
  }),
};

export type SettingName = keyof typeof SETTINGS;
type SettingValue<K extends SettingName> = (typeof SETTINGS)[K]["default"];
export type SettingSource = "default" | "env" | "cli";

/** Values from --set, keyed by setting name. */
const cliOverrides = new Map<SettingName, string>();

function resolveName(nameOrEnv: string): SettingName {
  const trimmed = nameOrEnv.trim();
  for (const [name, def] of Object.entries(SETTINGS)) {
    if (name === trimmed || def.env === trimmed.toUpperCase()) return name as SettingName;
  }
  const known = Object.entries(SETTINGS).map(([name, def]) => `${def.env} (${name})`);
  throw new Error(`Unknown setting "${nameOrEnv}". Known settings: ${known.join(", ")}`);
}

/**
 * Apply one `--set` value. Accepts `CHUNK_SIZE=300` or `chunkSize=300`.
 * Validates right away, so a bad value fails before any AI call.
 */
export function applySettingOverride(assignment: string): void {
  const eq = assignment.indexOf("=");
  if (eq <= 0) throw new Error(`--set expects NAME=value, got "${assignment}"`);
  const name = resolveName(assignment.slice(0, eq));
  const raw = assignment.slice(eq + 1);
  SETTINGS[name].parse(raw, SETTINGS[name].env);
  cliOverrides.set(name, raw);
}

/** Clear --set values. For tests. */
export function clearSettingOverrides(): void {
  cliOverrides.clear();
}

function rawSetting(name: SettingName): { raw?: string; source: SettingSource } {
  const cli = cliOverrides.get(name);
  if (cli !== undefined) return { raw: cli, source: "cli" };
  const env = process.env[SETTINGS[name].env];
  if (env !== undefined && env.trim() !== "") return { raw: env, source: "env" };
  return { source: "default" };
}

/** Current value of a setting. */
export function setting<K extends SettingName>(name: K): SettingValue<K> {
  const def = SETTINGS[name];
  const { raw } = rawSetting(name);
  if (raw === undefined) return def.default;
  return def.parse(raw, def.env) as SettingValue<K>;
}

export interface SettingInfo {
  name: SettingName;
  env: string;
  value: unknown;
  default: unknown;
  source: SettingSource;
  description: string;
}

export function listSettings(): SettingInfo[] {
  return (Object.keys(SETTINGS) as SettingName[]).map((name) => {
    const def = SETTINGS[name];
    return {
      name,
      env: def.env,
      value: setting(name),
      default: def.default,
      source: rawSetting(name).source,
      description: def.description,
    };
  });
}

/** One line per setting, for `npm start -- config`. */
export function formatSettings(): string {
  const rows = listSettings();
  const envWidth = Math.max(...rows.map((r) => r.env.length));
  return rows
    .map((r) => {
      const from = r.source === "default" ? "default" : `${r.source}, default ${String(r.default)}`;
      return `  ${r.env.padEnd(envWidth)}  ${String(r.value)}  (${from})\n  ${" ".repeat(envWidth)}  ${r.description}`;
    })
    .join("\n");
}

/** Compact `CHUNK_SIZE=300*` list for the usage summary; `*` marks non-defaults. */
export function settingsSummaryLine(): string {
  return listSettings()
    .map((r) => `${r.env}=${String(r.value)}${r.source === "default" ? "" : "*"}`)
    .join("  ");
}
