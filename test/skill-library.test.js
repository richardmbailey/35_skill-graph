import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { legacyPathSkillId } from "../skill-definitions.js";
import { createSkillLibrary } from "../skill-library.js";
import { readPackage } from "../skill-snapshots.js";

const markdown = (id, body = "Original instructions.") => `---\nname: ${id}\ndescription: Test skill.\n---\n\n${body}\n`;
const source = (id, folder) => ({ id, label: id, path: folder, enabled: true });
const exists = file => stat(file).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "skill-library-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const output = path.join(project, "skills");
  const alpha = path.join(root, "alpha");
  const beta = path.join(root, "beta");
  await Promise.all([output, alpha, beta, home].map(folder => mkdir(folder, { recursive: true })));
  const api = createSkillLibrary(project, { home });
  return { api, project, home, output, alpha, beta };
}

async function packageAt(collection, id, contents = markdown(id)) {
  const folder = path.join(collection, id);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "SKILL.md"), contents);
  return folder;
}

test("settings are local and discovery only happens during explicit refresh", async t => {
  const { project, home, alpha } = await fixture(t);
  const resource = await packageAt(alpha, "cli-skill");
  let discoveries = 0;
  const api = createSkillLibrary(project, {
    home,
    discoverInstalled: async () => (++discoveries, [{ path: path.join(resource, "SKILL.md") }]),
  });
  const first = await api.librarySettings();
  assert.equal(discoveries, 0);
  assert.deepEqual(first.sources.map(item => item.id), ["codex", "claude", "user-agents", "project-agents", "codex-installed"]);
  const installed = first.sources.filter(item => item.id === "codex-installed");
  await api.updateLibrarySettings({ sources: installed, hidden: ["cli-skill"] });
  assert.equal(discoveries, 0);
  assert.deepEqual(await api.createLibrarySkill({ id: "author", description: 'A "quoted" description.', instructions: "Local", toolAccess: true }),
    { id: "author", description: 'A "quoted" description.', toolAccess: true });
  const refreshed = await api.refreshLibrary();
  assert.equal(discoveries, 1);
  assert.deepEqual(refreshed.imported, ["cli-skill"]);
  assert.deepEqual((await api.librarySettings()).hidden, ["cli-skill"]);
  assert.equal(await api.libraryToolAccess("cli-skill"), true);
  assert.equal(await api.libraryToolAccess("author"), true);
  await assert.rejects(() => api.createLibrarySkill({ id: "author", description: "Duplicate", instructions: "Other" }), { status: 409 });
  await assert.rejects(() => api.updateLibrarySettings({ sources: [source("unsafe", path.join(project, "skills"))] }), { status: 400 });
});

test("refresh copies complete packages, safely dereferences in-package links, and tolerates unavailable sources", async t => {
  const { api, alpha, beta, output } = await fixture(t);
  const skill = await packageAt(alpha, "example");
  const script = path.join(skill, "script.sh");
  await writeFile(script, "#!/bin/sh\nexit 0\n");
  await chmod(script, 0o751);
  await mkdir(path.join(skill, "empty"));
  await mkdir(path.join(skill, ".git"));
  await writeFile(path.join(skill, ".git", "config"), "private repository config");
  await symlink("script.sh", path.join(skill, "script-alias.sh"));
  await writeFile(path.join(skill, ".skill-graph.json"), JSON.stringify({
    legacyPaths: [legacyPathSkillId("/unrelated/example/SKILL.md")],
  }));
  const escaped = await packageAt(alpha, "escaped");
  await symlink(path.join(skill, "SKILL.md"), path.join(escaped, "link"));
  await writeFile(path.join(alpha, "not-a-skill.txt"), "unrelated");
  await api.updateLibrarySettings({ sources: [source("missing", path.join(beta, "missing")), source("alpha", alpha)] });
  const result = await api.refreshLibrary();
  assert.deepEqual(result.imported, ["example"]);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings.join("\n"), /unsafe symbolic link/);
  const copied = path.join(output, "example");
  assert.equal(await readFile(path.join(copied, "SKILL.md"), "utf8"), markdown("example"));
  assert.equal(await readFile(path.join(copied, "script-alias.sh"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal((await stat(path.join(copied, "script.sh"))).mode & 0o111, 0o111);
  assert.equal((await stat(path.join(copied, "empty"))).isDirectory(), true);
  assert.equal(await exists(path.join(copied, ".git")), false);
  assert.deepEqual(await readdir(output), ["example"]);
  const portable = JSON.parse(await readFile(path.join(copied, ".skill-graph.json"), "utf8"));
  assert.ok(portable.legacyPaths.includes(legacyPathSkillId(path.join(skill, "SKILL.md"))));
  assert.ok(!portable.legacyPaths.includes(legacyPathSkillId("/unrelated/example/SKILL.md")));
  assert.deepEqual((await api.refreshLibrary()).unchanged, ["example"]);
  await chmod(script, 0o644);
  assert.deepEqual((await api.refreshLibrary()).updated, ["example"]);
  assert.equal((await stat(path.join(copied, "script.sh"))).mode & 0o111, 0);
});

test("keep persists for the current source version and replace detects stale decisions", async t => {
  const { api, alpha, output } = await fixture(t);
  const original = await packageAt(alpha, "example");
  const destination = path.join(output, "example", "SKILL.md");
  await api.updateLibrarySettings({ sources: [source("alpha", alpha)] });
  await api.refreshLibrary();
  await writeFile(destination, markdown("example", "Local edit."));
  const first = (await api.refreshLibrary()).conflicts[0];
  assert.match(first.reason, /edited/);
  await api.refreshLibrary({ resolutions: { [first.token]: "keep" } });
  assert.deepEqual((await api.refreshLibrary()).conflicts, []);
  await writeFile(path.join(original, "SKILL.md"), markdown("example", "Second version."));
  const second = (await api.refreshLibrary()).conflicts[0];
  assert.notEqual(first.token, second.token);
  await assert.rejects(() => api.refreshLibrary({ resolutions: { [first.token]: "replace" } }), { status: 409 });
  await writeFile(path.join(path.dirname(destination), "only-local"), "file removed by explicit replacement");
  const third = (await api.refreshLibrary()).conflicts[0];
  assert.notEqual(second.token, third.token);
  const result = await api.refreshLibrary({ resolutions: { [third.token]: "replace" } });
  assert.deepEqual(result.updated, ["example"]);
  assert.match(await readFile(destination, "utf8"), /Second version/);
  assert.equal(await exists(path.join(path.dirname(destination), "only-local")), false);
});

test("refresh reports collisions and preserves excluded, authored, and removed source skills", async t => {
  const { api, alpha, beta, output } = await fixture(t);
  await packageAt(alpha, "shared");
  await packageAt(beta, "Shared", markdown("shared", "Second collection."));
  await packageAt(beta, "excluded");
  await packageAt(beta, "local", markdown("local", "Second collection."));
  await packageAt(output, "local", markdown("local", "Authored here."));
  await api.updateLibrarySettings({ sources: [source("alpha", alpha), source("beta", beta)], excluded: ["excluded"] });
  const first = await api.refreshLibrary();
  assert.deepEqual(first.imported, ["shared"]);
  assert.deepEqual(first.conflicts.map(item => [item.id, item.source]), [["local", "beta"], ["shared", "beta"]]);
  const collision = first.conflicts.find(item => item.id === "shared");
  const replaced = await api.refreshLibrary({ resolutions: { [collision.token]: "replace" } });
  assert.deepEqual(replaced.updated, ["shared"]);
  assert.deepEqual(replaced.conflicts.map(item => [item.id, item.source]), [["local", "beta"], ["shared", "alpha"]]);
  await api.updateLibrarySettings({ sources: [] });
  assert.deepEqual((await api.refreshLibrary()).imported, []);
  assert.deepEqual(await readdir(output), ["local", "shared"]);
  assert.match(await readFile(path.join(output, "shared", "SKILL.md"), "utf8"), /Second collection/);
  assert.match(await readFile(path.join(output, "local", "SKILL.md"), "utf8"), /Authored here/);
});

test("replacing a shipped package preserves its local settings when the source supplies none", async t => {
  const { api, alpha, output } = await fixture(t);
  const shipped = await packageAt(output, "example");
  const incoming = await packageAt(alpha, "example", markdown("example", "Upstream."));
  const oldAlias = legacyPathSkillId("/another-collection/example/SKILL.md");
  const filename = path.join(shipped, ".skill-graph.json");
  await writeFile(filename, JSON.stringify({
    toolAccess: false,
    dependencies: ["shipped-helper"],
    legacyPaths: [oldAlias],
  }));
  await api.updateLibrarySettings({ sources: [source("alpha", alpha)] });
  const { conflicts: [conflict] } = await api.refreshLibrary();
  assert.equal(conflict.sourcePath, path.join(incoming, "SKILL.md"));
  await api.refreshLibrary({ resolutions: { [conflict.token]: "replace" } });
  const observed = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(observed.toolAccess, false);
  assert.deepEqual(observed.dependencies, ["shipped-helper"]);
  assert.ok(!observed.legacyPaths.includes(oldAlias));
  assert.match(await readFile(path.join(shipped, "SKILL.md"), "utf8"), /Upstream/);
});

test("two server processes serialize updates and a dead lock owner does not block them", async t => {
  const { api, project } = await fixture(t);
  await api.librarySettings();
  const lockDirectory = path.join(project, ".skill-graph", "locks");
  const script = `
    import { createSkillLibrary } from ${JSON.stringify(new URL("../skill-library.js", import.meta.url).href)};
    import { setTimeout } from "node:timers/promises";
    const [project, key] = process.argv.slice(1);
    const api = createSkillLibrary(project);
    if (key === "dead") await api.withLibraryLock(() => {
      console.log("locked");
      return setTimeout(10000);
    });
    else await api.updateLibrarySettings({ [key]: [key] });
  `;
  const child = key => spawn(process.execPath, ["--input-type=module", "-e", script, project, key], { stdio: ["ignore", "pipe", "inherit"] });
  const dead = child("dead");
  t.after(() => dead.kill());
  await once(dead.stdout, "data");
  const deadExit = once(dead, "exit");
  dead.kill("SIGKILL");
  await deadExit;
  const exits = await Promise.all([once(child("hidden"), "exit"), once(child("excluded"), "exit")]);
  assert.deepEqual(exits.map(([code]) => code), [0, 0]);
  const settings = await api.librarySettings();
  assert.deepEqual(settings.hidden, ["hidden"]);
  assert.deepEqual(settings.excluded, ["excluded"]);
  assert.deepEqual(await readdir(lockDirectory), []);
});

test("a pending interrupted replacement restores the previous package", async t => {
  const { api, output, project } = await fixture(t);
  await api.librarySettings();
  const privateDirectory = path.join(project, ".skill-graph");
  const stage = path.join(privateDirectory, "stage-test0123");
  await mkdir(stage);
  const original = await packageAt(output, "example");
  const incoming = await packageAt(stage, "package", markdown("example", "Staged replacement"));
  const after = (await readPackage(await realpath(incoming))).digest;
  await rename(original, path.join(stage, "previous"));
  await writeFile(path.join(privateDirectory, "library-pending.json"), JSON.stringify({
    stageName: path.basename(stage), id: "example", after,
  }));
  assert.deepEqual((await api.librarySettings()).skills.map(item => item.id), ["example"]);
  assert.equal(await readFile(path.join(original, "SKILL.md"), "utf8"), markdown("example"));
  assert.equal(await exists(stage), false);
});
