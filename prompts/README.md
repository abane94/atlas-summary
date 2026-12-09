# Prompts

Each prompt is a pair of TOML files, grouped by pipeline phase:

- `<phase>/<name>.inputs.toml`: what the prompt is for and the data the code injects.
- `<phase>/<name>.prompt.toml`: the prompt itself, as an ordered list of parts.

## inputs file

```toml
[prompt]
name = "shape-retry"
description = "What the prompt does."
usedBy = "lib/summarize.ts generateChunks"
output = "json"            # json (runJsonPrompt), prose (runProsePrompt), or fragment (only imported)

[[input]]
name = "problems"
description = "What the value holds, how the code formats it, and where it comes from."
```

Every input is a plain string. The calling code turns its data into that string
(joins lists, builds tables) before resolving.

## prompt file

```toml
[[promptPart]]
type = "text"
text = "Literal prompt text. "

[[promptPart]]
type = "placeholder"
name = "problems"          # an [[input]] of this prompt or of a prompt it imports

[[promptPart]]
type = "import"
prompt = "merge/preamble"  # another prompt, by its path under prompts/
```

An import is flattened in place: the imported prompt's parts (and its own
imports) are spliced in where the import part is. The imported prompt's inputs
become inputs of the importing prompt, so the caller passes one flat set of
values; an input both prompts declare is one value used in both places. Import
cycles are an error.

Imports cannot be conditional. When a block only appears sometimes (the merge
glossary), the code renders that prompt itself, or passes "", as a string input.

Resolving a prompt is: for each part in order (imports flattened), take its text
or the input's value and concatenate. Nothing is trimmed, escaped or added
between parts.

Prompts use plain newlines. If a backend needs another line break, it replaces
newlines itself when it sends the prompt. The AI backend also appends its output
rules (ai/json-output-rules or ai/prose-output-rules) when it sends a prompt.

Use `'''` for long markdown blocks (literal, no escapes; the newline right after
the opening `'''` is dropped, so a part that starts with a blank line has two
empty lines after it). Use `"..."` or `"""..."""` when you need `\n` or a
line-ending `\` to wrap a long line without a newline.

## Status

Every prompt the project sends is here. `output = "fragment"` marks prompts that
are only imported or rendered into others.

| Folder | Prompts | Code |
| --- | --- | --- |
| summarize | chunk-summary, shape-retry | lib/summarize.ts |
| merge | preamble, glossary, plot-sections, chronological-events, entities, new-terms, mis-transcriptions, open-questions | lib/session-data-gen.ts `mergePrompts` |
| vault | entity-match, existing-entity, new-entity, session-summary | lib/vault-data.ts `build*Prompt` |
| dedup | find-duplicates, merge-entities | lib/dedup-entities.ts |
| tags | backfill | lib/tag-entities.ts |
| shared | player-characters, tag-catalog, plot-section-type | imported by the prompts above |
| bench | key, judge | bench/lib/key.ts, bench/lib/judge.ts |
| ai | json-output-rules, prose-output-rules, json-retry, system, system-cli | lib/ai/*.js |

Code renders prompts with `renderPrompt("<folder>/<name>", { ...inputs })` from
lib/prompts.ts.

lib/prompts.test.ts loads every prompt in this folder and renders it with a
marker for each input, so a broken TOML file, a bad import or an input that
never reaches the text fails the tests. The tests do not pin the wording: edit
the text freely.
