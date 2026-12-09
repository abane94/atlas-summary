# Summary benchmark

Scores one version of a session's `merged.json` at a time against a fixed answer key, saves the result, and compares saved results. Use it to tell whether a prompt or pipeline change made the notes better.

Why it's built this way:

- **The transcript is read once per session**, when its answer key is drafted. Scoring a version never sends the transcript to the AI, and never sends two versions at once.
- **Scoring is one AI call** (about 25k tokens, roughly $0.35 on Opus): the judge grades the notes against the key's facts and labels the open questions. Everything else is checked in code.
- **Comparing is free.** `compare` reads only the saved result files.
- **The judge has to show its work.** Every grade comes with a quote, and code throws out grades whose quote is not in the notes.

## Workflow

### 1. Make an answer key (once per session)

```bash
npm run bench -- key 2026-11-23
```

This writes `bench/keys/2026-11-23.draft.json` (one AI call that reads the transcript). Review it before use; the key is the ground truth, so a wrong fact penalizes correct notes. In particular:

- Check each fact against the transcript. Fix weights: 3 = hook or major reveal, 2 = important detail, 1 = minor.
- Check `canonicalNames` against earlier sessions. Minor NPCs return (Garrett, Kawaica and Hanzuni all looked misheard in 2026-11-23 and were real).
- Rename it to `bench/keys/2026-11-23.json`.

The key grows as you benchmark. When a version makes a new mistake, add it so future versions are checked for it:

- a fact's `wrong` list: a known wrong version of that fact (e.g. "says Walker grabbed Glimmen").
- `mishearings`: a heard spelling with its `correct` term (or `null`) and `wrongGuesses`.
- `forbidden`: a regex that must never match the notes.

[`keys/2026-11-23.json`](keys/2026-11-23.json) is a worked example: hand-written from three versions' mistakes and checked against the transcript.

### 2. Score a version

Run the pipeline, then score its folder (or a `merged.json`):

```bash
npm run bench -- score summaries/2026-11-23 --label v4-glossary-fix
npm run bench -- score summaries/2026-11-23 --label v4 --no-ai   # code checks only, free
```

The date comes from the path, or pass `--date` / `--key`. The result goes to `bench/results/<date>/<label>.json`. Use labels that sort in order (`v1-…`, `v2-…`); `compare` orders by label.

A normal run overwrites `summaries/<date>`. To keep a version, run the pipeline into its own folder with `--subdir`:

```bash
npm start -- 2026-11-23 --subdir v4 --set CHUNK_SIZE=200   # → summaries/2026-11-23/v4/ (gitignored)
npm run bench -- score summaries/2026-11-23/v4 --label v4
```

A `--subdir` run also writes its prompt log to `<subdir>/ai-log/`, which `score` reads as "Pipeline cost". It can't be used with `vault`. Without `--subdir`, copy `.ai-log/` into the version's folder as `ai-log/` before scoring to record cost.

### 3. Compare

```bash
npm run bench -- compare bench/results/2026-11-23
npm run bench -- compare bench/results/2026-11-23 --all-facts
```

This prints the score table, counts, costs, the facts whose grade differs between versions, and each version's problems.

### Suites: several variants, several runs each

One run is one noisy sample. A suite runs each variant several times and averages them. Describe it in `bench/suites/<name>.json`:

```json
{
  "dates": ["2026-11-30"],
  "repeat": 2,
  "runs": [
    { "name": "c100", "set": { "CHUNK_SIZE": 100 } },
    { "name": "c200", "set": { "CHUNK_SIZE": 200 } }
  ]
}
```

`set` takes the same settings as `--set` (see `npm start -- config`); a run can override `repeat`, and `judgeModel` picks the judge's model. Then:

```bash
npm run bench -- suite bench/suites/chunk-size.json --dry-run   # what would run, chunk counts; free
npm run bench -- suite bench/suites/chunk-size.json
```

It goes through four phases and can be re-run to resume:

1. **Key.** If `keys/<date>.json` is missing, it drafts `keys/<date>.draft.json` and stops so you can review it (step 1 above). `--use-draft` scores against the unreviewed draft instead.
2. **Pipeline runs**, one at a time, into `summaries/<date>/<run>-r<i>/`. Finished runs (with a `merged.json`) are skipped, and a crashed run resumes its finished chunks. Each folder records its settings in `suite-run.json`. If you change a variant's `set`, the suite refuses to reuse the folder until you pass `--force`.
3. **Scoring.** Each run is scored to `results/<date>/<suite>/<run>-r<i>.json`, with one judge call per run. Runs already scored are skipped. `--rescore` redoes them; `--no-ai` gives metrics only.
4. **Report.** Writes `results/<date>/<suite>/summary.md` and prints it. The file is gitignored; `--report-only` rebuilds it from the saved result files alone, with no runs and no AI. It has two parts:
   - per-variant mean (min–max) of every score part, plus cost;
   - per-fact credit per variant (e.g. `1/2` vs `2/2`), followed by the usual every-run comparison.

`--force` deletes and redoes every run folder and re-scores it.

**Cost.** For a session of about 1,900 messages, a pipeline run costs about $3 and a judge call about $0.35. So 2 variants × 2 repeats costs about $14.

### 4. Change the rubric without re-judging

```bash
npm run bench -- rescore bench/results/2026-11-23
```

This recomputes the code checks and points with the current code and key, keeping each result's judge grades. Use it after changing weights in `lib/score.ts`, a check in `lib/metrics.ts`, or a key's `forbidden`/`mishearings`. New or reworded facts still need a fresh `score`.

## Files

| Path | What |
|---|---|
| `bench.ts` | CLI: `key`, `score`, `rescore`, `compare`, `suite` |
| `lib/suite.ts` | Suite config, run planning, per-variant report |
| `suites/<name>.json` | Suite configs |
| `rubric.md` | What each point means |
| `../prompts/bench/judge.prompt.toml` | Judge prompt. Edit freely; re-score to see the effect. |
| `../prompts/bench/key.prompt.toml` | Prompt that drafts an answer key from a transcript (imports `shared/player-characters`) |
| `lib/metrics.ts` | Code checks: counts, names, duplicates, forbidden patterns, mishearings |
| `lib/judge.ts` | Builds the judge prompt and checks its quotes |
| `lib/score.ts` | Points (`RUBRIC`) |
| `lib/compare.ts` | Comparison report |
| `keys/<date>.json` | Answer keys (reviewed) |
| `results/<date>/<label>.json` | Saved results (`results/<date>/<suite>/` for suites) |

The judge's calls are logged to `.ai-log-bench/` (gitignored), separate from the pipeline's `.ai-log/`.
