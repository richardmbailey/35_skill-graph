import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkBrowser } from "../browser-preflight.js";

test("Mac preflight uses the configured isolated runner and requires evidence of rendering", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browser-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = ["SKILL_GRAPH_CHROME_BIN", "SKILL_GRAPH_ISOLATED_TEST_IMAGE", "SKILL_GRAPH_DOCKER_BIN", "CODEX_BIN"];
  for (const key of keys) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  // A Mac without Docker should get setup guidance before either launcher is invoked.
  process.env.CODEX_BIN = path.join(dir, "unused-codex");
  const check = () => checkBrowser(dir, new AbortController().signal, "darwin");
  const unconfigured = await check();
  assert.equal(unconfigured.status, "unavailable");
  assert.match(unconfigured.message, /isolated test runner/i);

  const docker = path.join(dir, "docker");
  process.env.SKILL_GRAPH_DOCKER_BIN = docker;
  process.env.SKILL_GRAPH_ISOLATED_TEST_IMAGE = "sha256:" + "b".repeat(64);
  for (const [output, exit, expected] of [
    ["skill-graph-browser-ready", 0, "passed"],
    ["", 0, "failed"],
    ["skill-graph-browser-ready", 1, "failed"],
    ["", 125, "unavailable"],
  ]) {
    await writeFile(docker, '#!/usr/bin/env node\n' +
      'const fs = require("node:fs"); const assert = require("node:assert/strict");\n' +
      'const {entry, files} = JSON.parse(fs.readFileSync(0, "utf8"));\n' +
      'assert.equal(files.length, 1); assert.equal(files[0].path, entry);\n' +
      'assert(process.argv.includes("--network=none"));\n' +
      'console.log(' + JSON.stringify(output) + '); process.exitCode = ' + exit + ';\n', {mode:0o700});
    const result = await check();
    assert.equal(result.status, expected, result.message);
    assert.equal(result.runner, "isolated");
    assert.match(result.message, /isolated/i);
  }
});
