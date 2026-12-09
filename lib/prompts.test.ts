import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadPrompt, PROMPTS_DIR, renderPrompt } from "./prompts.ts";

/** Every prompt under prompts/, as "<folder>/<name>". */
function promptNames(dir = PROMPTS_DIR): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".prompt.toml"))
    .map((file) => file.replace(/\.prompt\.toml$/, "").split(path.sep).join("/"))
    .sort();
}

describe("prompts/", () => {
  const names = promptNames();

  it("has prompts", () => {
    assert.ok(names.length > 0);
  });

  for (const name of names) {
    it(`${name} loads and renders every input`, () => {
      const prompt = loadPrompt(name);
      const values = Object.fromEntries(prompt.inputs.map((input) => [input.name, `<<${input.name}>>`]));
      const rendered = renderPrompt(name, values);
      assert.ok(rendered.trim().length > 0, "renders to text");
      for (const [input, marker] of Object.entries(values)) {
        assert.ok(rendered.includes(marker), `input ${input} appears in the prompt`);
      }
    });
  }
});

describe("renderPrompt", () => {
  /** Write prompts named name → [inputs toml, prompt toml] into a fresh folder. */
  function promptFiles(files: Record<string, [string, string]>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompts-test-"));
    for (const [name, [inputs, prompt]] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.inputs.toml`), inputs);
      fs.writeFileSync(path.join(dir, `${name}.prompt.toml`), prompt);
    }
    return dir;
  }

  function promptDir(inputs: string, prompt: string): string {
    return promptFiles({ p: [inputs, prompt] });
  }

  const part = (fields: string) => `[[promptPart]]\n${fields}\n`;
  const text = (value: string) => part(`type = "text"\ntext = ${JSON.stringify(value)}`);
  const placeholder = (name: string) => part(`type = "placeholder"\nname = "${name}"`);
  const importOf = (name: string) => part(`type = "import"\nprompt = "${name}"`);
  const inputsFor = (...names: string[]) =>
    `[prompt]\ndescription = "test"\n${names.map((n) => `[[input]]\nname = "${n}"\ndescription = "${n}"\n`).join("")}`;

  const INPUTS = `
[prompt]
description = "test"

[[input]]
name = "who"
description = "a name"
`;

  const PROMPT = `
[[promptPart]]
type = "text"
text = '''
Hello, '''

[[promptPart]]
type = "placeholder"
name = "who"

[[promptPart]]
type = "text"
text = "!\\n"
`;

  it("joins parts in order with nothing added", () => {
    const dir = promptDir(INPUTS, PROMPT);
    assert.equal(renderPrompt("p", { who: "Gerk" }, dir), "Hello, Gerk!\n");
    assert.equal(loadPrompt("p", dir).output, "json");
  });

  it("rejects missing and unknown inputs", () => {
    const dir = promptDir(INPUTS, PROMPT);
    assert.throws(() => renderPrompt("p", {}, dir), /missing input\(s\): who/);
    assert.throws(() => renderPrompt("p", { who: "Gerk", wat: "x" }, dir), /no input\(s\) named: wat/);
  });

  it("rejects a placeholder that is not a declared input", () => {
    const dir = promptDir(INPUTS, PROMPT.replace('name = "who"', 'name = "whom"'));
    assert.throws(() => loadPrompt("p", dir), /"whom", which is not an input/);
  });

  it("rejects an unknown part type", () => {
    const dir = promptDir(INPUTS, PROMPT.replace('type = "placeholder"', 'type = "slot"'));
    assert.throws(() => loadPrompt("p", dir), /type "slot"/);
  });

  it("flattens an imported prompt in place and inherits its inputs", () => {
    const dir = promptFiles({
      "shared/greeting": [inputsFor("who"), text("Hello, ") + placeholder("who")],
      p: [inputsFor("where"), importOf("shared/greeting") + text(" from ") + placeholder("where") + text(".")],
    });
    const template = loadPrompt("p", dir);
    assert.deepEqual(template.inputs.map((i) => [i.name, i.importedFrom]), [["where", undefined], ["who", "shared/greeting"]]);
    assert.ok(template.parts.every((p) => p.type !== ("import" as string)));
    assert.equal(renderPrompt("p", { who: "Gerk", where: "Haven Hold" }, dir), "Hello, Gerk from Haven Hold.");
    assert.throws(() => renderPrompt("p", { where: "Haven Hold" }, dir), /missing input\(s\): who/);
  });

  it("lets the importing prompt use an imported input, and shares a name declared by both", () => {
    const dir = promptFiles({
      a: [inputsFor("who"), text("[") + placeholder("who") + text("]")],
      p: [inputsFor("who"), importOf("a") + text(" and ") + placeholder("who")],
      q: [inputsFor(), importOf("a") + text(" again ") + placeholder("who")],
    });
    assert.equal(renderPrompt("p", { who: "Ord" }, dir), "[Ord] and Ord");
    assert.equal(renderPrompt("q", { who: "Ord" }, dir), "[Ord] again Ord");
  });

  it("follows nested imports and rejects cycles", () => {
    const nested = promptFiles({
      a: [inputsFor(), text("A")],
      b: [inputsFor(), importOf("a") + text("B")],
      c: [inputsFor(), importOf("b") + importOf("a") + text("C")],
    });
    assert.equal(renderPrompt("c", {}, nested), "ABAC");
    const cyclic = promptFiles({
      a: [inputsFor(), importOf("b")],
      b: [inputsFor(), importOf("a")],
    });
    assert.throws(() => loadPrompt("a", cyclic), /import cycle: a → b → a/);
  });

  it("rejects an import with no prompt or a missing file", () => {
    assert.throws(() => loadPrompt("p", promptDir(INPUTS, part('type = "import"'))), /no prompt to import/);
    assert.throws(() => loadPrompt("p", promptDir(INPUTS, importOf("nope"))), /Cannot read prompt file .*nope\.inputs\.toml/);
  });
});
