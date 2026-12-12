# atlas-summary

Campaign notes for **Arches of Atlas**, built from D&D session transcripts and
published at <https://abane94.github.io/atlas-summary>.

This repo holds only the campaign data. The tool that produces it is
[abane94/dnd-transcribe](https://github.com/abane94/dnd-transcribe).

## Layout

| Folder | What it holds |
| --- | --- |
| `transcripts/<date>/` | Session inputs: `transcript.md` and an optional `recap.md` |
| `summaries/<date>/` | Chunk summaries (`summary-N.json`), `chunks.json` and `merged.json` |
| `vault-data/` | Entity JSON (`npcs/`, `locations/`, …) and session logs (`log/`) |
| `vault-data/existing/` | Hand-written Obsidian notes and map images, merged into the site |
| `bench/keys/`, `bench/results/`, `bench/suites/` | Benchmark answer keys, scored runs and suite definitions |
| `config/` | Campaign config the tool reads: `campaign.toml` (DM, players, premise, site title and URL, extra tags) and `transcript-typos.toml` (transcript corrections and ambiguous hearings) |
| `quartz.config.yaml` | Site configuration. The title and base URL come from `[site]` in `config/campaign.toml` |
| `site/` | Generated `quartz.config.yaml` with the `[site]` values filled in (not committed) |

## Adding a session

Check out `dnd-transcribe` next to this repo and point its `project.config.json` here:

```json
{ "campaignDir": "../atlas-summary" }
```

Then add `transcripts/<date>/transcript.md` (and `recap.md`) here, and run the pipeline from
the tool repo:

```bash
npm start -- config check <date>   # a new player or changed screen name shows up here
npm start -- <date>
npm start -- vault <date>
```

See its README. When a new player joins, add a `[[players]]` block to `config/campaign.toml`.
Commit the new `transcripts/`, `summaries/` and `vault-data/` files here.

## Site

Each push to `main`, or a manual run from the Actions tab, runs
[deploy-pages.yml](.github/workflows/deploy-pages.yml). It checks out `dnd-transcribe` at
`TOOL_REF`, generates the vault markdown from `vault-data/`, builds it with Quartz and
publishes it to GitHub Pages. The tool repo is private, so the checkout uses the
`TOOL_DEPLOY_KEY` secret (a read-only deploy key on `dnd-transcribe`).
