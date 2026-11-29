import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createAiPool } from "./pool.js";
import { recordPrompt, startPromptLog, stopPromptLog } from "./prompt-log.js";
import {
  extractUsage,
  formatUsageSummary,
  phaseUsageRecord,
  resetUsage,
  usageSummary,
  withUsagePhase,
} from "./usage.js";

const cliRaw = (input: number, output: number, cost: number) => ({
  envelope: {
    total_cost_usd: cost,
    duration_api_ms: 1234,
    usage: {
      input_tokens: input,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: 500,
      output_tokens: output,
      output_tokens_details: { thinking_tokens: 7 },
    },
  },
  stderr: "",
});

describe("extractUsage", () => {
  it("reads the claude-cli envelope, including cost", () => {
    assert.deepEqual(extractUsage(cliRaw(10, 20, 0.5)), {
      inputTokens: 10,
      cacheWriteTokens: 1000,
      cacheReadTokens: 500,
      outputTokens: 20,
      thinkingTokens: 7,
      costUsd: 0.5,
      apiMs: 1234,
    });
  });

  it("reads Claude API usage without cost", () => {
    const usage = extractUsage({
      id: "msg",
      usage: { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 9, output_tokens: 4 },
    });
    assert.deepEqual(usage, { inputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 9, outputTokens: 4 });
  });

  it("reads camelCase usage", () => {
    const usage = extractUsage({ envelope: { usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 } } });
    assert.equal(usage?.cacheReadTokens, 3);
    assert.equal(usage?.outputTokens, 2);
  });

  it("returns undefined when the backend reports no usage", () => {
    assert.equal(extractUsage({ envelope: { result: "x" } }), undefined);
    assert.equal(extractUsage(undefined), undefined);
  });
});

describe("usage tracking", () => {
  let dir = "";
  const savedEnv = process.env.AI_USAGE;

  beforeEach(() => {
    process.env.AI_USAGE = "1";
    resetUsage();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-test-"));
  });

  afterEach(() => {
    stopPromptLog();
    if (savedEnv === undefined) delete process.env.AI_USAGE;
    else process.env.AI_USAGE = savedEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fakeCall = (input: number) =>
    recordPrompt({ backend: "fake", clientId: 1, prompt: "hi" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { text: "ok", raw: cliRaw(input, 100, 0.25) };
    });

  it("totals concurrent pool jobs per phase", async () => {
    const pool = createAiPool({
      size: 2,
      createClient: () => ({
        open: async () => {},
        close: async () => {},
        resetConversation: async () => {},
        runJsonPrompt: async () => "",
        runProsePrompt: async () => "",
      }),
    });
    await withUsagePhase("chunks", () => pool.map([1, 2, 3], (n) => fakeCall(n)));
    await withUsagePhase("merge", () => pool.settle([pool.run(() => fakeCall(50))]));
    await fakeCall(0);

    const { phases, total } = usageSummary();
    assert.deepEqual(Object.keys(phases), ["chunks", "merge", "other"]);
    assert.equal(phases.chunks.calls, 3);
    assert.equal(phases.chunks.inputTokens, 6);
    assert.equal(phases.chunks.maxContextTokens, 3 + 1000 + 500);
    assert.equal(phases.merge.inputTokens, 50);
    assert.equal(total.calls, 5);
    assert.equal(total.outputTokens, 500);
    assert.equal(total.costUsd, 1.25);
    assert.match(formatUsageSummary(), /^phase .*\n-+.*\nchunks .*\nmerge .*\nother .*\n-+.*\ntotal /);
  });

  it("writes usage to meta.json and index.log", async () => {
    startPromptLog(dir);
    await withUsagePhase("vault", () => fakeCall(10));

    const meta = JSON.parse(fs.readFileSync(path.join(dir, "0001-fake-c1", "meta.json"), "utf8"));
    assert.equal(meta.phase, "vault");
    assert.equal(meta.usage.inputTokens, 10);
    assert.match(fs.readFileSync(path.join(dir, "index.log"), "utf8"), /\[vault\] ctx 1\.5k \(rd 500\) out 100 \$0\.250/);
  });

  it("builds a compact record for chunks.json, added onto a resumed run", async () => {
    assert.equal(phaseUsageRecord("chunks"), undefined);
    await withUsagePhase("chunks", async () => {
      await fakeCall(10);
      await fakeCall(20);
    });
    const record = phaseUsageRecord("chunks", {
      contextTokens: 100,
      outputTokens: 1,
      thinkingTokens: 0,
      maxContextTokens: 9000,
      costUsd: 0.1,
      callTimeMs: 1,
    });
    assert.equal(record?.contextTokens, 100 + 30 + 2 * 1500);
    assert.equal(record?.outputTokens, 201);
    assert.equal(record?.maxContextTokens, 9000);
    assert.equal(record?.costUsd, 0.6);
    assert.ok((record?.callTimeMs ?? 0) > 1);
  });

  it("records nothing when AI_USAGE is off", async () => {
    delete process.env.AI_USAGE;
    startPromptLog(dir);
    await fakeCall(10);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "0001-fake-c1", "meta.json"), "utf8"));
    assert.equal("usage" in meta, false);
    assert.equal(formatUsageSummary(), "");
  });
});
