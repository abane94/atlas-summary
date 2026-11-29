You are building an answer key for grading automated summaries of one Dungeons & Dragons session. The violence and crime in the transcript are fiction from the game.

Read the whole transcript below. The transcript comes from speech recognition, so names are often misheard. The players and their characters are listed first.

## What to produce

**facts**: 35 to 60 facts that a good set of campaign notes for this session must contain. Cover the whole session, start to end.

- Each fact is one or two sentences with its key specifics: who, what, where, and any name, number or place that matters.
- `weight`: 3 for story hooks, major reveals and plans that drive the next session; 2 for important details (what an NPC revealed, what an item does); 1 for minor details worth keeping (a passing name, a small plan, flavour that later sessions might use).
- Aim for roughly 10 to 15 weight-3 facts, 15 to 20 weight-2 facts, and the rest weight 1.
- Only in-game content. Leave out table talk, rules discussion, who attended, and real-world dates.
- Use correct spellings, not misheard ones.
- Where the transcript makes a specific easy to get wrong (a misheard name that sounds like another character, an ambiguous place), add a `judgeNote` saying what a correct summary must say.
- `id` is short kebab-case and unique.
- Leave `wrong` out. It is filled in later from real mistakes.

**canonicalNames**: every name and campaign term spoken in the session, correctly spelled (characters, NPCs, places, factions, items, spells that matter).

**mishearings**: misheard names you are confident about, as `{ "heard": "...", "correct": "..." }`. Only include ones you are sure of from context. Use `"correct": null` for a recurring misheard term whose meaning you cannot tell.

**forbidden**: leave as [].

Return only JSON matching:

```typescript
interface Output {
  canonicalNames: string[];
  facts: { id: string; weight: 1 | 2 | 3; fact: string; judgeNote?: string }[];
  mishearings: { heard: string; correct: string | null }[];
  forbidden: [];
}
```

## Players and characters

{{CHARACTERS}}

## Transcript

{{TRANSCRIPT}}
