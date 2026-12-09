import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  applySettingOverride,
  clearSettingOverrides,
  listSettings,
  setting,
  settingsSummaryLine,
} from "./config.ts";
import { splitEvenly } from "./transcript.js";

describe("settings", () => {
  const saved = process.env.CHUNK_SIZE;
  afterEach(() => {
    clearSettingOverrides();
    if (saved === undefined) delete process.env.CHUNK_SIZE;
    else process.env.CHUNK_SIZE = saved;
  });

  it("uses the default, then env, then --set", () => {
    delete process.env.CHUNK_SIZE;
    assert.equal(setting("chunkSize"), 200);
    process.env.CHUNK_SIZE = "250";
    assert.equal(setting("chunkSize"), 250);
    assert.equal(listSettings()[0].source, "env");
    applySettingOverride("chunkSize=900");
    assert.equal(setting("chunkSize"), 900);
    applySettingOverride("CHUNK_SIZE=901");
    assert.equal(setting("chunkSize"), 901);
    assert.equal(listSettings()[0].source, "cli");
    assert.equal(settingsSummaryLine(), "CHUNK_SIZE=901*");
  });

  it("rejects bad values and unknown names", () => {
    assert.throws(() => applySettingOverride("CHUNK_SIZE=0"), /positive integer/);
    assert.throws(() => applySettingOverride("CHUNK_SIZE=abc"), /positive integer/);
    assert.throws(() => applySettingOverride("NOPE=1"), /Unknown setting "NOPE"/);
    assert.throws(() => applySettingOverride("CHUNK_SIZE"), /NAME=value/);
    process.env.CHUNK_SIZE = "-3";
    assert.throws(() => setting("chunkSize"), /CHUNK_SIZE must be a positive integer/);
  });
});

describe("splitEvenly", () => {
  const items = Array.from({ length: 1938 }, (_, i) => i);

  it("keeps every item, in order, with no tiny trailing chunk", () => {
    const chunks = splitEvenly(items, 100);
    assert.equal(chunks.length, 20);
    assert.deepEqual(chunks.flat(), items);
    for (const chunk of chunks) assert.ok(chunk.length >= 96 && chunk.length <= 100);
  });

  it("gives one chunk when the size covers the input", () => {
    assert.deepEqual(splitEvenly(items, 1938), [items]);
    assert.deepEqual(splitEvenly(items, 100_000), [items]);
    assert.equal(splitEvenly(items, 1937).length, 2);
  });

  it("handles small inputs", () => {
    assert.deepEqual(splitEvenly([], 10), []);
    assert.deepEqual(splitEvenly([1, 2, 3], 1), [[1], [2], [3]]);
  });
});
