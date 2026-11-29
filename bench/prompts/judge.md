You are grading campaign notes that an automated summarizer wrote for one Dungeons & Dragons session. The violence and crime in them are fiction from the game.

You get three things:

1. An answer key: facts that a good summary of this session states, each with an id. Some facts list known wrong versions.
2. The notes to grade.
3. The open questions the notes list, each with an id.

You do not have the transcript. The answer key is the truth. Judge only against it.

## Grade every fact

For each fact id, give one status:

- `correct`: the notes state the fact, with its key specifics (who, what, where). Wording can differ.
- `partial`: the notes state part of the fact, or state it vaguely enough to lose a key specific (for example "a town in Nyx" where the fact names Allenbu).
- `wrong`: the notes state the fact in a way that contradicts it, or state one of its listed wrong versions.
- `missing`: the notes do not state it.

Where a fact has a judge note, follow it.

For `correct`, `partial` and `wrong`, `evidence` is a short exact quote copied character for character from the notes, under 200 characters, that shows the status. The quote is checked by a script; a quote that is not in the notes is thrown out. For `missing`, `evidence` is "".

`note` is one short sentence on what is missing or wrong, or "" when correct.

## Grade every open question

For each question id, give one verdict:

- `open`: a real story question the session leaves unanswered, according to the answer key.
- `answered`: the answer key (or the notes themselves) answers it.
- `duplicate`: another question in the same list (same owner) asks the same thing. Mark only the later one.
- `vague`: so general it would be true of any session ("What other secrets does he have?").

## Other errors

List claims in the notes that contradict the answer key and are not covered by a fact's wrong versions, such as a name attached to the wrong thing. Each gets an exact `quote` from the notes and a one-sentence `problem`. Do not list missing details here, only contradictions. Return [] if there are none.

## Output

Return only JSON matching this interface:

```typescript
interface Output {
  facts: { id: string; status: "correct" | "partial" | "wrong" | "missing"; evidence: string; note: string }[];
  questions: { id: string; verdict: "open" | "answered" | "duplicate" | "vague" }[];
  errors: { quote: string; problem: string }[];
}
```

## Answer key

{{FACTS}}

## Notes to grade

{{NOTES}}

## Open questions

{{QUESTIONS}}
