# Moving campaign data out of the project

Goal: make the tool usable with more than one campaign. **This first step only moves
generated data into a campaign folder outside the code.** Removing campaign-specific content
from the app comes later, in separate pieces (see the last section).

Line numbers below were correct on 2026-12-09 and will drift.

## Decision: an untracked config file points at the campaign folder

An untracked config file at the repo root records where the campaign folder is. Every data
path is resolved from it.

- **File:** `project.config.json`, listed in `.gitignore`. A tracked
  `project.config.example.json` shows its shape, the same way `.env.example` does. (The name
  is not settled; change it if you prefer another.)
- **Shape:**

  ```json
  { "campaignDir": "../atlas-campaign" }
  ```

- **Resolution:** a relative `campaignDir` resolves against the repo root, not against the
  current directory, so commands behave the same from any folder.
- **No file:** the campaign folder defaults to the repo root, which is today's layout. That
  means the code change can land and be tested before any data moves.
- **Not in `.env`:** `.env` stays for tool settings (backend, API key, concurrency).

### Code shape

Add a `lib/paths.ts` that reads the config file once and exports:

| Helper | Resolves to |
|---|---|
| `campaignDir()` | `campaignDir` from the config, or the repo root |
| `transcriptsDir()` | `<campaign>/transcripts` |
| `summariesRoot()` | `<campaign>/summaries` |
| `vaultDataDir()` | `<campaign>/vault-data` (holds `existing/`) |
| `vaultOutDir()` | `<campaign>/vault` (generated markdown) |
| `benchKeysDir()` | `<campaign>/bench/keys` |
| `benchResultsDir()` | `<campaign>/bench/results` |
| `benchSuitesDir()` | `<campaign>/bench/suites` |
| `aiLogDir()` | `<campaign>/.ai-log` (`AI_LOG_DIR` still wins) |

Inside the campaign folder, keep the folder names used today. Moving the data is then a plain
`mv`, and bench JSON that stores relative paths (`runDir`, `transcript`) keeps working.

Don't use `process.chdir(campaignDir())` as a shortcut. Bench spawns the CLI with
`cwd: REPO_ROOT` and builds paths from it, so "where the code is" and "where the data is" must
stay separate values.

## What is code and what is data

| Code (the tool) | Campaign data |
|---|---|
| `lib/`, `src/`, `scripts/` | `transcripts/` |
| `prompts/` (except the campaign parts listed at the end) | `summaries/` |
| `bench/*.ts`, `bench/lib/`, `bench/rubric.md` | `vault-data/` (including `existing/`: Obsidian notes, map images) |
| `flake.nix`, `package*.json`, `tsconfig.json` | `vault/` (generated markdown, gitignored) |
| `.env` / `.env.example` | `bench/keys/`, `bench/results/`, `bench/suites/` (they name session dates) |
| `project.config.example.json` | `quartz.config.yaml`, `.github/workflows/deploy-pages.yml` |

Leftovers to delete or move with the data: the tracked root `2026-08-03/` folder (31 files),
loose files at the top of `transcripts/`, `__vault-data/`, `___vault-data/`,
`summaries/__2026-11-09/`, and the empty `site/`.

## Hardcoded paths to change

### 1. Data paths relative to the current directory (most of the work)

- [lib/transcript.js:71-73](../lib/transcript.js#L71-L73): `transcripts/${date}/recap.md` and `transcript.md`
- [lib/summarize.ts:47-62](../lib/summarize.ts#L47-L62): `summariesDir()` and `transcriptDir()`. These are already the right shape and only need a root added.
- [lib/summarize.ts:87](../lib/summarize.ts#L87): `listDatedFolders("transcripts")`
- [lib/summarize.ts:184](../lib/summarize.ts#L184) and [:222](../lib/summarize.ts#L222): `vault-data/log` and `vault-data/<type>` for status
- [lib/vault-data.ts:330](../lib/vault-data.ts#L330), [:524-525](../lib/vault-data.ts#L524-L525), [:566-567](../lib/vault-data.ts#L566-L567), [:1121](../lib/vault-data.ts#L1121): default `'summaries'` / `'vault-data'` arguments
- [lib/dedup-entities.ts:204](../lib/dedup-entities.ts#L204), [:224](../lib/dedup-entities.ts#L224), [:486](../lib/dedup-entities.ts#L486), [:587](../lib/dedup-entities.ts#L587): default `"vault-data"`
- [lib/tag-entities.ts:226](../lib/tag-entities.ts#L226), [:249](../lib/tag-entities.ts#L249): default `"vault-data"`
- [lib/generate-markdown.ts:197](../lib/generate-markdown.ts#L197): `generateMarkdown('vault-data', 'vault')`. Line 19 derives `existing/` from the root it is given, so it follows automatically.
- [src/cli.ts:301](../src/cli.ts#L301), [:396](../src/cli.ts#L396), [:479](../src/cli.ts#L479), [:496](../src/cli.ts#L496): literal folder names. Help and error text at 57-60, 86-87, 266 and 304 also mentions them.
- [bench/bench.ts:76](../bench/bench.ts#L76): `vaultNames()` reads `"vault-data"`
- [bench/bench.ts:32](../bench/bench.ts#L32): `LOG_DIR = ".ai-log-bench"`
- [bench/lib/suite.ts:158](../bench/lib/suite.ts#L158): `path.join("summaries", date, label)`
- [scripts/fix-nested-json.ts:7-8](../scripts/fix-nested-json.ts#L7-L8): a one-off script, probably better deleted than ported

### 2. Data paths tied to the code location (these break silently once the data moves)

- [bench/lib/key.ts:13-14](../bench/lib/key.ts#L13-L14): `KEYS_DIR` is relative to the code
- [bench/bench.ts:29-31](../bench/bench.ts#L29-L31): `REPO_ROOT` and `RESULTS_DIR`. `REPO_ROOT` is also the spawn `cwd` at [:249](../bench/bench.ts#L249) and the base for `at()` at [:260](../bench/bench.ts#L260) and [:282](../bench/bench.ts#L282). Keep `REPO_ROOT` for spawning the CLI and use `campaignDir()` for data.
- [lib/ai/prompt-log.js:32-35](../lib/ai/prompt-log.js#L32-L35): the default `.ai-log`. `AI_LOG_DIR` already overrides it. It's scratch output, but bench copies it next to runs, so it belongs with the data.

### 3. Paths tied to the code location that stay as they are

- [lib/prompts.ts:10](../lib/prompts.ts#L10): `PROMPTS_DIR`
- [src/cli.ts:540](../src/cli.ts#L540) and [bench/bench.ts:424](../bench/bench.ts#L424): `.env`
- `lib/ai/cursor.js:40` and `lib/ai/claude-cli.js:34`: temporary agent workspaces under `os.tmpdir()`

### 4. Outside the code

- **CI** ([deploy-pages.yml](../.github/workflows/deploy-pages.yml)): it runs `node lib/generate-markdown.ts`, builds Quartz from `-s "../vault"` and copies `quartz.config.yaml`. In a data repo it needs to check out the tool repo and write a `project.config.json` that points back at the data checkout.
- **`.gitignore`:** `/vault/`, `summaries/*/*/`, `bench/keys/*.draft.json`, `.ai-log/` and `.ai-log-bench/` move with the data. Add `project.config.json`.
- **Docs:** [README.md](../README.md), [bench/README.md](../bench/README.md) and [prompts/README.md](../prompts/README.md) all describe the current layout.

## Repo split (later)

**Keep the current repo (`abane94/atlas-summary`) for the Atlas campaign data, and create a new
repo for the tool.**

- The repo name and the Pages URL (`abane94.github.io/atlas-summary`) are already
  campaign-named. Keeping the data here leaves the published site where it is, with no Pages
  reconfiguration.
- The deploy workflow and `quartz.config.yaml` are campaign-specific and already live here.
- The data dominates the history by size (about 56 MB against a small codebase).
  `git filter-repo --path lib --path src --path prompts --path bench ...` can carry the code
  history into the new repo while leaving the data behind. The local folder name
  `dnd-transcribe-summary` already suits the tool repo.

Once the split happens, the tool repo's `project.config.json` points at a checkout of the
campaign repo.

## Campaign-specific content still in the app (follow-ups)

These would become a campaign config file plus prompt overrides inside the campaign folder,
read through the same `campaignDir()`.

- [lib/transcript.js:13-65](../lib/transcript.js#L13-L65): the name-correction table (Gerk, Vecna, Atlas, Langdale, player→character mappings)
- [prompts/shared/player-characters.prompt.toml](../prompts/shared/player-characters.prompt.toml): the player/character table
- [lib/entity-tags.ts:6-29](../lib/entity-tags.ts#L6-L29): `CLOSED_ENTITY_TAGS`, which feeds `prompts/shared/tag-catalog`
- [lib/generate-markdown.ts:82-84](../lib/generate-markdown.ts#L82-L84): the fallback index title ("Archesof Atlas!", missing space included) and the "world of Atlas" welcome text
- `quartz.config.yaml` (page title, base URL) and `-b abane94.github.io/atlas-summary` in CI

## Done

- 2026-12-09: added `project.config.json` (untracked, set to `"."` for now),
  `project.config.example.json` and the resolver in [lib/paths.ts](../lib/paths.ts). Every data
  path in sections 1 and 2 above now goes through it, along with `.ai-log` and `.ai-log-bench`.
  The dedup and tags AI tables, bench `merged.path`/`key.path` and answer-key `transcript` are
  written relative to the campaign folder and read back with `campaignPath()`. That leaves the
  CI, `.gitignore` and docs items in section 4, plus actually moving the data.

- 2026-12-09: changed the `vault/` line in `.gitignore` to `/vault/`. The old rule also matched
  `prompts/vault/`, so its 4 prompt pairs (`entity-match`, `existing-entity`, `new-entity`,
  `session-summary`) had never been committed, and a fresh clone couldn't run the vault step.
