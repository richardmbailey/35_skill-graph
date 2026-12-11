import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";
import { captureLegacySkills, capturedSkill } from "../skill-snapshots.js";

const project = fileURLToPath(new URL("../", import.meta.url));
const flow = {
  goal: "Test archived skills", max: 1, entry: "../first", edges: [],
  skills: [
    { id: "../first", name: "First", prompt: "" },
    { id: "__proto__", name: "Second", prompt: "" },
    { id: "review", kind: "human-review", name: "Review", prompt: "" },
  ],
};
const binary = Buffer.from([0, 255, 10, 137]);

async function fixture(t) {
  const temporary = await mkdtemp(path.join(tmpdir(), "skill-snapshots-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const app = path.join(temporary, "app");
  await mkdir(app);
  await Promise.all([
    ...["sessions.js", "skill-snapshots.js", "run-connections.js", "prompt-records.js", "skill-catalog.js", "public", "package.json"].map((name) =>
      cp(path.join(project, name), path.join(app, name), { recursive: true })),
    symlink(path.join(project, "node_modules"), path.join(app, "node_modules")),
  ]);
  const sessions = await import(pathToFileURL(path.join(app, "sessions.js")));
  const packageDir = path.join(temporary, "source");
  await mkdir(path.join(packageDir, "scripts", "empty"), { recursive: true });
  const original = path.join(packageDir, "SKILL.md");
  await writeFile(original, "---\nname: source\n---\nOriginal instructions\n");
  const script = path.join(packageDir, "scripts", "run");
  await writeFile(script, binary);
  await chmod(script, 0o745);
  await symlink("scripts", path.join(packageDir, "helpers"));
  const alias = path.join(temporary, "alias");
  await symlink(packageDir, alias);
  const sources = new Map([[flow.skills[0].id, original], [flow.skills[1].id, path.join(alias, "SKILL.md")]]);
  return { temporary, sessions, packageDir, original, sources };
}

test("a session deduplicates captured packages and replays after the source disappears", async (t) => {
  const { sessions, packageDir, original, sources } = await fixture(t);
  const id = await sessions.createSession(flow, sources);
  const dir = await sessions.sessionDirectory(id);
  const first = await capturedSkill(dir, flow.skills[0].id);
  const second = await capturedSkill(dir, flow.skills[1].id);
  assert.equal(first.path, second.path);
  assert.equal(first.source, original);
  assert.equal(second.source, sources.get(flow.skills[1].id));
  assert.equal(await capturedSkill(dir, "review"), null);
  assert.equal((await readdir(path.join(dir, "captured-skills"))).length, 2);
  assert.equal(path.dirname(first.path), path.join(await realpath(dir), "captured-skills", first.digest));
  await rm(packageDir, { recursive: true });
  await sessions.saveStep(dir, { number: 1, name: "First", message: "Completed" }, { files: [] });
  assert.equal((await sessions.readRun(dir)).canReplay, true);

  const replay = await sessions.createSession(flow, new Map(), dir);
  const replayDir = await sessions.sessionDirectory(replay);
  assert.deepEqual(await sessions.readRun(replayDir), { flow, history: [], canReplay: true });
  const saved = await capturedSkill(replayDir, flow.skills[0].id);
  assert.equal(saved.content, first.content);
  assert.equal(saved.digest, first.digest);
  const savedScript = path.join(path.dirname(saved.path), "helpers", "run");
  assert.deepEqual(await readFile(savedScript), binary);
  assert.equal((await stat(savedScript)).mode & 0o111, 0o101);
  assert.ok((await stat(path.join(path.dirname(savedScript), "empty"))).isDirectory());

  const response = new PassThrough();
  response.writeHead = (status) => assert.equal(status, 200);
  const archive = buffer(response);
  await sessions.downloadSession(replay, response);
  const zipPath = `${replay}/captured-skills/${saved.digest}/helpers/run`;
  const archived = execFileSync("python3", ["-c", `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    item = archive.getinfo(sys.argv[1])
    assert (item.external_attr >> 16) & 0o111 == 0o101
    assert archive.getinfo(sys.argv[2]).is_dir()
    sys.stdout.buffer.write(archive.read(item))
`, zipPath, zipPath.replace(/run$/, "empty/")], { input: await archive });
  assert.deepEqual(archived, binary);
});

test("unsafe or corrupted captures do not publish a new session", async (t) => {
  const { sessions, packageDir, sources } = await fixture(t);
  await assert.rejects(sessions.createSession(flow), /No verified skill source/);
  assert.deepEqual(await sessions.listSessions(), []);
  const escape = path.join(packageDir, "outside");
  await symlink("..", escape);
  await assert.rejects(sessions.createSession(flow, sources), /unsafe symbolic link/);
  assert.deepEqual(await sessions.listSessions(), []);
  await rm(escape);

  const original = await sessions.createSession(flow, sources);
  const dir = await sessions.sessionDirectory(original);
  const { path: skill } = await capturedSkill(dir, flow.skills[0].id);
  const resource = path.join(path.dirname(skill), "scripts", "run");
  await chmod(resource, 0o745);
  await writeFile(resource, Buffer.from([0, 255, 10, 138]));
  assert.equal((await sessions.readRun(dir)).canReplay, false);
  await assert.rejects(capturedSkill(dir, flow.skills[0].id), /has changed/);
  await assert.rejects(sessions.createSession(flow, sources, dir), /has changed/);
  assert.deepEqual(await sessions.listSessions(), [original]);
  assert.deepEqual(await readdir(path.dirname(dir)), [original]);
  await writeFile(resource, binary);
  const manifest = path.join(dir, "captured-skills", "manifest.json");
  const bytes = await readFile(manifest, "utf8");
  await chmod(manifest, 0o644);
  await writeFile(manifest, bytes.trimEnd());
  assert.equal((await sessions.readRun(dir)).canReplay, false);
  await assert.rejects(capturedSkill(dir, flow.skills[0].id), /manifest is invalid/);
  await rm(path.join(dir, "captured-skills"), { recursive: true });
  await assert.rejects(capturedSkill(dir, flow.skills[0].id), /snapshots are missing/);
});

test("legacy resume captures packages once while preserving the original workflow", async (t) => {
  const { temporary, sessions, original, sources } = await fixture(t);
  const dir = path.join(temporary, "old-run");
  await mkdir(dir);
  const workflow = path.join(dir, "workflow.json");
  const contents = JSON.stringify(flow, null, 2);
  await writeFile(workflow, contents);
  assert.deepEqual(await sessions.readRun(dir), { flow, history: [], canReplay: false });
  assert.equal(await capturedSkill(dir, flow.skills[0].id), null);
  await Promise.all([captureLegacySkills(dir, flow, sources), captureLegacySkills(dir, flow, sources)]);
  await writeFile(original, "Changed source");
  await captureLegacySkills(dir, flow, new Map());
  assert.equal(await readFile(workflow, "utf8"), contents);
  assert.match((await capturedSkill(dir, flow.skills[0].id)).content, /Original instructions/);
  assert.equal((await sessions.readRun(dir)).canReplay, false);
  await assert.rejects(sessions.createSession(flow, sources, dir), /captured when the original run started/);
});

test("the archive and download preserve the reason the run finished", async t => {
  const { runStatus } = await import("../public/run-status.js");
  const { sessions, sources } = await fixture(t);
  assert.equal(runStatus(undefined), "Run in progress");
  assert.equal(runStatus({next:"second"}), "Run in progress");
  for (const [final, expected] of [
    [{}, "Workflow complete"],
    [{limited:true}, "Step limit reached"],
    [{stopReason:"Audit round limit reached"}, "Audit round limit reached"],
    [{stopReason:"Retry limit reached"}, "Retry limit reached"],
    [{handoff:{pending:[{gate:"review"}]}}, "Finished with outstanding checks"],
  ]) {
    const id = await sessions.createSession(flow, sources);
    const dir = await sessions.sessionDirectory(id);
    await sessions.saveStep(dir, { number:1, name:"First", message:"Result", next:null, ...final }, { files:[] });
    assert.equal(runStatus((await sessions.readRun(dir)).history.at(-1)), expected);
    const response = new PassThrough();
    response.writeHead = status => assert.equal(status, 200);
    const archive = buffer(response);
    await sessions.downloadSession(id, response);
    const text = execFileSync("python3", ["-c",
      "import io, sys, zipfile; print(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read(sys.argv[1]).decode())",
      id + "/run.md"], {input:await archive, encoding:"utf8"});
    assert.equal(text.split("\n")[2], expected);
  }
});
