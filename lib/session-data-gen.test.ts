import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEntityQuestions, buildGlossary, cleanMergedSessionData, collectEntityReports, mergePrompts } from "./session-data-gen.ts";
import type { EntityUpdate, MergedSessionData, SessionChunkSummary } from "./types/session.ts";

function entity(notes: string[] = []): EntityUpdate {
  return { existing: "", entityType: "NPC", notes, titles: [], personality: [], quotesThemes: [], openQuestions: [] };
}

function merged(overrides: Partial<MergedSessionData>): MergedSessionData {
  return {
    plotSections: [],
    chronologicalEvents: [],
    entities: {},
    dedupedEntities: {},
    misTranscriptions: [],
    openQuestions: [],
    newTerms: [],
    ...overrides,
  };
}

describe("cleanMergedSessionData", () => {
  it("drops mis-transcriptions with no likely term", () => {
    const out = cleanMergedSessionData(merged({
      misTranscriptions: [
        { likely: "", heard: ["Torix"], notes: "room name" },
        { likely: "  ", heard: ["Glaive"], notes: "" },
        { likely: "Vemir", heard: ["Mamir"], notes: "" },
      ],
    }));
    assert.deepEqual(out.misTranscriptions.map((m) => m.likely), ["Vemir"]);
  });

  it("drops phrase-length likely values", () => {
    const out = cleanMergedSessionData(merged({
      misTranscriptions: [{ likely: "I found her next to a tomato field", heard: ["I've had a next to mate"], notes: "" }],
    }));
    assert.deepEqual(out.misTranscriptions, []);
  });

  it("removes the correct spelling from heard and drops groups left empty", () => {
    const out = cleanMergedSessionData(merged({
      misTranscriptions: [
        { likely: "Kuroka", heard: ["Kuroka", "Karoka", "karoka"], notes: "" },
        { likely: "Vemir", heard: ["Vemir"], notes: "" },
      ],
    }));
    assert.deepEqual(out.misTranscriptions, [{ likely: "Kuroka", heard: ["Karoka"], notes: "" }]);
  });

  it("merges groups whose likely differs only by case or punctuation", () => {
    const out = cleanMergedSessionData(merged({
      misTranscriptions: [
        { likely: "Shadow Gale", heard: ["Shadow Grail"], notes: "Assassins." },
        { likely: "shadow-gale", heard: ["shall gale"], notes: "Assassins." },
      ],
    }));
    assert.deepEqual(out.misTranscriptions, [{ likely: "Shadow Gale", heard: ["Shadow Grail", "shall gale"], notes: "Assassins." }]);
  });

  it("dedupes open questions ignoring case and punctuation", () => {
    const out = cleanMergedSessionData(merged({
      openQuestions: ["What is a Helm of Brilliance?", "what is a helm of brilliance", "Who is Vemir?"],
    }));
    assert.deepEqual(out.openQuestions, ["What is a Helm of Brilliance?", "Who is Vemir?"]);
  });

  it("drops new terms that are entities and merges same-name terms", () => {
    const out = cleanMergedSessionData(merged({
      entities: { Kuroka: entity(["Leads the Shadow Gale."]) },
      newTerms: [
        { name: "Kuroka", notes: ["Leader."] },
        { name: "Beastling", notes: ["Beast-folk race."] },
        { name: "beastling", notes: ["Beast-folk race.", "Moxie is one."] },
      ],
    }));
    assert.deepEqual(out.newTerms, [{ name: "Beastling", notes: ["Beast-folk race.", "Moxie is one."] }]);
  });

  it("dedupes entity fields", () => {
    const out = cleanMergedSessionData(merged({
      entities: { Moxie: entity(["Untrained.", "untrained", "Young."]) },
    }));
    assert.deepEqual(out.entities.Moxie.notes, ["Untrained.", "Young."]);
  });
});

describe("applyEntityQuestions", () => {
  it("replaces questions for returned entities and keeps the rest", () => {
    const moxie = { ...entity(), openQuestions: ["What is Moxie?", "Why was she alone?"] };
    const mikkel = { ...entity(), openQuestions: ["Why Kuroka?"] };
    const out = applyEntityQuestions({ Moxie: moxie, Mikkel: mikkel }, { Moxie: ["Why was she alone?"] });
    assert.deepEqual(out.Moxie.openQuestions, ["Why was she alone?"]);
    assert.deepEqual(out.Mikkel.openQuestions, ["Why Kuroka?"]);
  });

  it("clears questions when the entity comes back empty", () => {
    const out = applyEntityQuestions({ Moxie: { ...entity(), openQuestions: ["What is Moxie?"] } }, { Moxie: [] });
    assert.deepEqual(out.Moxie.openQuestions, []);
  });

  it("leaves entities untouched when the response has no map", () => {
    const entities = { Moxie: { ...entity(), openQuestions: ["q"] } };
    assert.equal(applyEntityQuestions(entities, undefined), entities);
  });
});

describe("buildGlossary", () => {
  const row = (heard: string, likely: string, notes = "") => ({ heard, likely, notes });

  it("includes hearings every chunk agrees on", () => {
    assert.equal(buildGlossary([row("Karoka", "Kuroka"), row("karoka", "Kuroka")]), "- Karoka → Kuroka");
  });

  it("skips a guess when another chunk left the hearing unknown", () => {
    assert.equal(buildGlossary([row("Gloom and Zag", ""), row("Gloom and Zag", "Glimmen")]), "");
  });

  it("skips a guess its own notes hedge", () => {
    assert.equal(buildGlossary([row("Eat the wear", "Vemir", "Possibly")]), "");
    assert.equal(buildGlossary([row("Garrett", "Gerk", "Context of screaming; uncertain")]), "");
  });

  it("skips a hearing with conflicting guesses", () => {
    assert.equal(buildGlossary([row("Darren", "Araden"), row("Darren", "Sylan")]), "");
  });

  it("treats guesses differing only by case as agreement and skips correct spellings", () => {
    assert.equal(buildGlossary([row("Ritter", "Rita"), row("Ritter", "rita"), row("Vemir", "Vemir")]), "- Ritter → Rita");
  });
});

describe("collectEntityReports", () => {
  const chunk = (entities: Record<string, EntityUpdate>): SessionChunkSummary => ({
    plotSections: [], chronologicalEvents: [], entities, misTranscriptions: [], openQuestions: [], newTerms: [],
  });

  it("keeps each chunk's report apart, numbered in session order, without empty fields", () => {
    const summaries = [
      chunk({ Kendall: { ...entity(["Female; acting head of House Dorkin."]), existing: "Acting head" } }),
      chunk({ Moxie: entity(["Stays behind."]) }),
      chunk({ Kendall: entity(["Elkar's son, not his mother."]) }),
    ];
    assert.deepEqual(collectEntityReports(summaries), {
      Kendall: [
        { chunk: 1, entityType: "NPC", existing: "Acting head", notes: ["Female; acting head of House Dorkin."] },
        { chunk: 3, entityType: "NPC", notes: ["Elkar's son, not his mother."] },
      ],
      Moxie: [{ chunk: 2, entityType: "NPC", notes: ["Stays behind."] }],
    });
    // The reports copy the lists, so later edits can't reach the chunk summaries.
    assert.equal(summaries[0].entities.Kendall.notes.length, 1);
  });

  it("is what the entity merge prompt receives", () => {
    const prompt = mergePrompts.entities(collectEntityReports([chunk({ Kendall: entity(["x"]) })]), "");
    assert.match(prompt, /"chunk": 1/);
    assert.match(prompt, /the higher `chunk` number wins/);
    assert.match(prompt, /the later one is the correction/);
  });
});
