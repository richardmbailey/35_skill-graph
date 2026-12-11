import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readTestOutcome } from "../audit-outcome.js";

test("a large audit is verified in full before the coordinator returns its routing summary", async t => {
  delete process.env.SKILL_GRAPH_AUDIT_SCRIPT;
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "skill-audit-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, "src");
  await mkdir(src);
  for (let i = 0; i < 1500; i++) await writeFile(path.join(src, "input".repeat(42) + i), "test");
  await writeFile(path.join(dir, "brief.md"), "Fixture");
  const checks = ["project", "audit"].map(kind => ({
    kind, id: kind, argv: ["python3", "-c", kind === "project" ? "raise SystemExit(1)" : "pass"], timeout_seconds: 10,
  }));
  const plan = path.join(dir, "plan.json");
  await writeFile(plan, JSON.stringify({
    version: 1, builder_id: "builder", input_paths: ["src"], protected_paths: ["brief.md"], checks,
  }));
  const control = ["--state-dir", path.join(dir, "evidence")];
  const cli = fileURLToPath(new URL("../skills/rb-audit-test-suite/scripts/test_loop.py", import.meta.url));
  const verifier = fileURLToPath(new URL("../runtime/audit-coordinator.py", import.meta.url));
  function run(args, expected) {
    const r = spawnSync("python3", ["-I", ...args], { cwd: dir, maxBuffer: 8000000 });
    assert.equal(r.status, expected, r.stderr.toString());
    return r.stdout;
  }
  run([cli, "init", ...control, "--project", dir, "--plan", plan], 0);
  run([cli, "run", ...control], 1);
  const full = run([verifier, "status", ...control, "--require-verified"], 1);
  assert.ok(full.length > 1024 ** 2);
  const read = () => readTestOutcome(dir, "evidence", new AbortController().signal);
  const result = await read();
  assert.equal(result.route, "fail");
  assert.equal(result.checks[0].exit_code, 1);
  await writeFile(JSON.parse(full).rounds[0].checks[0].stdout, "changed");
  await assert.rejects(read, /command log changed/);
});
