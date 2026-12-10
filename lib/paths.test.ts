import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { campaignDir, campaignPath, campaignRelative, resolveCampaignDir } from "./paths.ts";

describe("resolveCampaignDir", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paths-"));
  const repo = path.join(tmp, "repo");
  const sibling = path.join(tmp, "campaign");
  fs.mkdirSync(repo);
  fs.mkdirSync(sibling);
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("uses the repo root when there is no config file", () => {
    assert.deepEqual(resolveCampaignDir(repo, undefined), { dir: repo, source: "default (repo root)" });
  });

  it("resolves relative paths against the repo root, not the current directory", () => {
    const cwd = process.cwd();
    process.chdir(os.tmpdir());
    try {
      assert.equal(resolveCampaignDir(repo, '{ "campaignDir": "." }').dir, repo);
      assert.equal(resolveCampaignDir(repo, '{ "campaignDir": "../campaign" }').dir, sibling);
    } finally {
      process.chdir(cwd);
    }
  });

  it("keeps an absolute path", () => {
    const loc = resolveCampaignDir(repo, JSON.stringify({ campaignDir: sibling }));
    assert.deepEqual(loc, { dir: sibling, source: "project.config.json" });
  });

  it("rejects a malformed config or a missing folder", () => {
    assert.throws(() => resolveCampaignDir(repo, "{ nope"), /not valid JSON/);
    assert.throws(() => resolveCampaignDir(repo, "{}"), /needs a "campaignDir" string/);
    assert.throws(() => resolveCampaignDir(repo, '{ "campaignDir": 3 }'), /needs a "campaignDir" string/);
    assert.throws(() => resolveCampaignDir(repo, "null"), /needs a "campaignDir" string/);
    assert.throws(() => resolveCampaignDir(repo, '{ "campaignDir": "../missing" }'), /does not exist/);
  });
});

describe("campaignPath / campaignRelative", () => {
  it("round-trip a path inside the campaign folder", () => {
    const rel = path.join("vault-data", "npcs", "x.json");
    assert.equal(campaignPath(rel), path.join(campaignDir(), rel));
    assert.equal(campaignRelative(campaignPath(rel)), rel);
  });

  it("pass an absolute path through campaignPath unchanged", () => {
    const abs = path.join(os.tmpdir(), "elsewhere", "merged.json");
    assert.equal(campaignPath(abs), abs);
    assert.equal(campaignPath(campaignRelative(abs)), abs);
  });

  it("call the campaign folder itself '.'", () => {
    assert.equal(campaignRelative(campaignDir()), ".");
  });
});
