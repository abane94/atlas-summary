/**
 * Where campaign data lives.
 *
 * The untracked `project.config.json` at the repo root names the campaign folder:
 *
 *   { "campaignDir": "." }
 *
 * A relative `campaignDir` resolves against the repo root, never the current
 * directory. With no config file the campaign folder is the repo root.
 *
 * Folder helpers return absolute paths. Paths shown to the AI or saved in data
 * files are written relative to the campaign folder (`campaignRelative`) and
 * read back with `campaignPath`, so they keep working when the folder moves.
 *
 * Code stays anchored to the repo: prompts/, .env and the scripts bench spawns.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = "project.config.json";

export interface CampaignLocation {
  dir: string;
  /** Where `dir` came from, for display. */
  source: string;
}

/**
 * Resolve the campaign folder from the config file's text (undefined when there
 * is no file). Throws on a malformed config or a folder that does not exist.
 */
export function resolveCampaignDir(repoRoot: string, configText: string | undefined): CampaignLocation {
  if (configText === undefined) return { dir: repoRoot, source: "default (repo root)" };
  const configPath = path.join(repoRoot, CONFIG_FILE);
  let config: unknown;
  try {
    config = JSON.parse(configText);
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON: ${(error as Error).message}`);
  }
  const raw = (config as { campaignDir?: unknown } | null)?.campaignDir;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${configPath} needs a "campaignDir" string, e.g. { "campaignDir": "." }`);
  }
  const dir = path.resolve(repoRoot, raw);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Campaign folder ${dir} (campaignDir in ${configPath}) does not exist.`);
  }
  return { dir, source: CONFIG_FILE };
}

let cached: CampaignLocation | undefined;

function location(): CampaignLocation {
  if (!cached) {
    const file = path.join(REPO_ROOT, CONFIG_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    cached = resolveCampaignDir(REPO_ROOT, text);
  }
  return cached;
}

/** Absolute path of the campaign folder. */
export function campaignDir(): string {
  return location().dir;
}

/** Where the campaign folder setting came from, for `config` output. */
export function campaignDirSource(): string {
  return location().source;
}

/** A path inside the campaign folder. Absolute input is returned unchanged. */
export function campaignPath(...parts: string[]): string {
  return path.resolve(campaignDir(), ...parts);
}

/** `p` relative to the campaign folder, for prompts, stored JSON and log lines. */
export function campaignRelative(p: string): string {
  return path.relative(campaignDir(), path.resolve(p)) || ".";
}

export const transcriptsDir = () => campaignPath("transcripts");
export const summariesRoot = () => campaignPath("summaries");
export const vaultDataDir = () => campaignPath("vault-data");
/** Generated website markdown. */
export const vaultOutDir = () => campaignPath("vault");
export const benchKeysDir = () => campaignPath("bench", "keys");
export const benchResultsDir = () => campaignPath("bench", "results");
/** Default prompt log for pipeline runs (AI_LOG_DIR overrides it). */
export const aiLogDir = () => campaignPath(".ai-log");
/** Prompt log for bench key and judge calls. */
export const benchAiLogDir = () => campaignPath(".ai-log-bench");
