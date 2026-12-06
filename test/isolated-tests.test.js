import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isolatedManifest, prepareIsolatedTests, runIsolatedTests } from "../isolated-tests.js";

const artifact = (path, content) => ({ path, content, encoding: "utf8" });
const entry = "tests/live.cjs";
const manifest = (files) => artifact(isolatedManifest, JSON.stringify({ entry, files }));

test("the isolated bundle only contains explicitly selected returned artifacts", () => {
  const files = [entry, "app.js"];
  const bundle = prepareIsolatedTests([manifest(files), artifact(entry, ""), artifact("app.js", "x"), artifact("extra.txt", "not selected")]);
  assert.deepEqual(bundle.files.map(({ path }) => path), files);
  assert.deepEqual(bundle.files[1], { path: "app.js", content: "eA==" });
  assert.equal(bundle.digests[1].sha256, "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881");
  for (const unsafe of ["../outside", "/absolute", "tests/../app.js", "node_modules/app.js", entry]) {
    assert.throws(() => prepareIsolatedTests([manifest([entry, unsafe]), artifact(entry, "")]), /relative artifact paths/);
  }
  assert.throws(() => prepareIsolatedTests([manifest(files), artifact(entry, "")]), /Return app.js exactly once/);
  assert.throws(() => prepareIsolatedTests([manifest([entry]), artifact(entry, "x".repeat(8 * 1024 * 1024 + 1))]), /exceeds 8 MiB/);
  assert.equal(prepareIsolatedTests([]), null);
});

test("the runner sends the bundle without a mount and preserves the engine exit outcome", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "skill-graph-docker-test-"));
  const binary = path.join(directory, "docker");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = { SKILL_GRAPH_DOCKER_BIN: binary, SKILL_GRAPH_ISOLATED_TEST_IMAGE: "sha256:" + "e".repeat(64) };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  await writeFile(binary, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
for (const flag of ['--network=none', '--read-only', '--pull=never', '--user=pwuser', '--cap-drop=ALL']) assert.ok(args.includes(flag));
assert.ok(!args.some(arg => /^(-v|--volume|--mount)(=|$)/.test(arg)));
const { entry, files } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
assert.equal(entry, 'tests/live.cjs');
assert.equal(files.length, 1);
console.log('test output');
process.exitCode = Number(Buffer.from(files[0].content, 'base64').toString());
`, { mode: 0o700 });
  const signal = new AbortController().signal;
  for (const [exitCode, status] of [[0, "passed"], [1, "failed"], [125, "blocked"]]) {
    const result = await runIsolatedTests([manifest([entry]), artifact(entry, String(exitCode))], signal);
    assert.equal(result.status, status);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.output, "test output");
  }
  assert.equal((await runIsolatedTests([manifest([entry])], signal)).status, "blocked");
  assert.equal((await runIsolatedTests([], signal)).status, "not_requested");
});
