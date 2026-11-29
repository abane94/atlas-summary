# Scoring rubric

A version's score is out of 100: four parts, each shown separately so a trade-off (more detail but more errors) is visible instead of hidden in the total. The weights live in `RUBRIC` in [lib/score.ts](lib/score.ts). Change them there, then run `npm run bench -- rescore bench/results/<date>` to recompute every saved result without AI.

| Part | Points | Source | Measures |
|---|---:|---|---|
| Coverage | 40 | AI judge | Does it contain what happened? |
| Accuracy | 25 | judge + code | Does it say anything false? |
| Open questions | 15 | AI judge | Are the open questions real and still open? |
| Cleanliness | 20 | code | Is it free of junk, duplicates and plumbing? |

With `--no-ai`, only accuracy (the code-checked part) and cleanliness are scored, out of 45.

## Coverage (40)

Each fact in the answer key has a weight: 3 for hooks and major reveals, 2 for important details, 1 for minor ones. The judge marks each fact correct (full credit), partial (half), wrong or missing (none). Coverage is the weighted share of credit, times 40.

The judge must quote the notes for every status other than missing. Code checks each quote against the notes (ignoring case, punctuation and spacing). A status with a quote that is not found is downgraded: correct → partial, partial → missing, wrong → missing. So the judge can't claim a fact is covered without showing where.

## Accuracy (25)

Starts at 25 and loses:

| Problem | Each | Found by |
|---|---:|---|
| Fact stated wrongly | 3 × fact weight | judge (verified quote) |
| Other contradiction of the key | 2 | judge (verified quote) |
| Mis-transcription mapped to a known-wrong term | 2 | code, from the key's `mishearings` |
| Unknown name: a capitalized word mid-sentence that is in neither the transcript, the key's names, nor the vault | 1 | code |

## Open questions (15)

The judge labels every session and entity open question: open (a real unanswered story question), answered (the session answers it), duplicate (repeats an earlier question in the same list) or vague. Points are the share labelled open, times 15. A version with no questions gets full points; check the question counts in `compare` if that matters.

## Cleanliness (20)

Starts at 20 and loses, all found by code:

| Problem | Each |
|---|---:|
| Merge plumbing in the notes ("row", "input", "chunk", "batch") | 2 |
| Forbidden pattern: global out-of-character ones (player absent, fourth wall, DM's notes, a real year) plus the key's own | 2 |
| A spelling the output itself lists as misheard, still used in the notes | 1 |
| Mis-transcription with no intended term | 0.5 |
| New term that is also an entity | 1 |
| Duplicate open question within one list (same text, or 60%+ word overlap with 3+ shared words) | 1 |
| Near-duplicate plot bullets (same test) | 0.5 |

## Reading results

- Compare versions only when they were scored against the same answer key; `compare` warns otherwise. After editing a key, rescore with `score` (AI) for coverage to be comparable. `rescore` only refreshes the code-checked parts.
- The judge is an AI and can vary between runs. Differences of a fact or two between versions are noise until they repeat. The fact table in `compare` shows exactly which facts moved, so check those by hand before acting on them.
- Coverage only measures facts in the key. A version can add true details the key lacks without credit, and a lean version can score well on cleanliness by dropping detail. Read coverage and cleanliness together.
