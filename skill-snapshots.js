import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isControlBlock } from "./public/provider-config.js";

export const skillSnapshotsVersion = 1;
const snapshotFolder = "captured-skills";
const manifestName = "manifest.json";
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const skillIds = (flow) => [
  ...flow.skills.filter((node) => !isControlBlock(node)).map((node) => node.id),
  ...(flow.skillDependencies ?? []).map(dependency => dependency.key),
];
const isSkillPath = (file) => typeof file === "string" && path.isAbsolute(file) && path.basename(file) === "SKILL.md";

function workflowDigest({ skillSnapshotsDigest, ...flow }) {
  return sha256(JSON.stringify(flow));
}

function snapshotError(message) {
  return Object.assign(new Error(message), { status: 409 });
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function sameVersion(before, after) {
  return before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs;
}

async function readRegular(file, expected) {
  expected ??= await lstat(file);
  if (!expected.isFile() || await realpath(file) !== file)
    throw snapshotError(`Skill snapshot requires a regular file: ${file}`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!sameVersion(expected, before) || await realpath(file) !== file)
      throw snapshotError(`Skill file changed during capture or validation: ${file}`);
    const bytes = await handle.readFile();
    if (!sameVersion(before, await handle.stat()) || await realpath(file) !== file)
      throw snapshotError(`Skill file changed during capture or validation: ${file}`);
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readPackage(root, { allowLinks = false, retain = () => false, include = () => true } = {}) {
  const entries = [];
  async function visit(file, name, ancestors) {
    const resolved = await realpath(file);
    if (!isInside(root, resolved) || (!allowLinks && resolved !== file))
      throw snapshotError(`Skill package contains an unsafe symbolic link: ${file}`);
    const info = await lstat(resolved);
    if (info.isDirectory()) {
      if (ancestors.has(resolved) || await realpath(resolved) !== resolved)
        throw snapshotError(`Skill package contains an unsafe directory link: ${file}`);
      if (name) entries.push({ name, directory: true });
      const nested = new Set([...ancestors, resolved]);
      for (const child of (await readdir(resolved)).sort()) {
        const nameInPackage = name ? name + "/" + child : child;
        if (!include(nameInPackage)) continue;
        if (/[\\:\x00-\x1f\x7f]/.test(child))
          throw snapshotError(`Skill package contains a filename unsafe to archive: ${child}`);
        await visit(path.join(resolved, child), nameInPackage, nested);
      }
      if (!sameVersion(info, await lstat(resolved)) || await realpath(file) !== resolved)
        throw snapshotError(`Skill directory changed during capture or validation: ${file}`);
      return;
    }
    const bytes = await readRegular(resolved, info);
    if (file !== resolved && await realpath(file) !== resolved)
      throw snapshotError(`Skill link changed during capture: ${file}`);
    entries.push({ name, bits: info.mode & 0o111, digest: sha256(bytes), ...(retain(name) && { bytes }) });
  }
  await visit(root, "", new Set());
  if (!entries.some(({ name, directory }) => name === "SKILL.md" && !directory))
    throw snapshotError(`Skill package is missing SKILL.md: ${root}`);
  const digest = sha256(JSON.stringify(entries.map(({ name, directory, bits, digest }) =>
    directory ? [name] : [name, bits, digest])));
  return { digest, entries };
}

export async function writePackage(root, entries, { writable = false } = {}) {
  await mkdir(root);
  for (const { name, directory, bits, bytes } of entries) {
    const file = path.join(root, name);
    if (directory) await mkdir(file);
    else {
      await writeFile(file, bytes, { flag: "wx" });
      await chmod(file, (writable ? 0o644 : 0o444) | bits);
    }
  }
}

async function storedWorkflow(dir) {
  return JSON.parse(await readFile(path.join(dir, "workflow.json"), "utf8"));
}

async function loadManifest(dir, flow) {
  const marker = flow.skillSnapshotsVersion;
  const root = path.join(dir, snapshotFolder);
  const folder = await lstat(root).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!folder && marker === undefined) return null;
  if (!folder?.isDirectory() || (marker !== undefined && marker !== skillSnapshotsVersion))
    throw snapshotError("The session's skill snapshots are missing or invalid.");
  let bytes, manifest;
  try {
    bytes = await readRegular(path.join(root, manifestName));
    manifest = JSON.parse(bytes);
  } catch (error) {
    throw snapshotError(`The session's skill capture manifest cannot be read: ${error.message}`);
  }
  const expected = new Set(skillIds(flow));
  if (manifest?.version !== skillSnapshotsVersion ||
      manifest.capturedOnResume !== (marker === undefined) ||
      (marker !== undefined && flow.skillSnapshotsDigest !== sha256(bytes)) ||
      manifest.workflowDigest !== workflowDigest(flow) ||
      !Array.isArray(manifest.nodes))
    throw snapshotError("The session's skill capture manifest is invalid.");
  const nodes = new Map();
  for (const entry of manifest.nodes) {
    if (!expected.delete(entry?.id) || !isSkillPath(entry.source) ||
        typeof entry.digest !== "string" || !digestPattern.test(entry.digest))
      throw snapshotError("The session's skill capture manifest has an invalid package reference.");
    nodes.set(entry.id, entry);
  }
  if (expected.size) throw snapshotError("The session's skill capture manifest is missing a skill.");
  const digests = new Set([...nodes.values()].map((entry) => entry.digest));
  const actual = await readdir(root);
  if (actual.length !== digests.size + 1 || actual.some((name) => name !== manifestName && !digests.has(name)))
    throw snapshotError("The session's skill snapshot folder does not match its manifest.");
  return { root, bytes, manifest, nodes, digests };
}

async function checkedPackage(snapshots, digest, retain) {
  const root = path.join(snapshots.root, digest);
  const copy = await readPackage(root, { retain }).catch((error) => {
    throw snapshotError(`The captured skill package ${digest} cannot be read: ${error.message}`);
  });
  if (copy.digest !== digest)
    throw snapshotError(`The captured skill package ${digest} has changed.`);
  return { ...copy, root };
}

async function fromArchive(dir, flow, target) {
  const previous = await storedWorkflow(dir);
  const snapshots = await loadManifest(dir, previous);
  if (!snapshots || snapshots.manifest.capturedOnResume)
    throw snapshotError("Replay requires the skill packages captured when the original run started.");
  const ids = skillIds(flow);
  if (ids.length !== snapshots.nodes.size || !ids.every((id) => snapshots.nodes.has(id)))
    throw snapshotError("The replay workflow does not match the captured skills.");
  for (const digest of snapshots.digests) {
    const { entries } = await checkedPackage(snapshots, digest, () => true);
    await writePackage(path.join(target, digest), entries);
  }
  return ids.map((id) => snapshots.nodes.get(id));
}

async function fromSources(flow, sources, target) {
  const nodes = [];
  const digests = new Set();
  const packages = new Map();
  for (const id of skillIds(flow)) {
    const source = sources.get(id);
    if (!isSkillPath(source))
      throw snapshotError(`No verified skill source is available for “${id}”.`);
    const root = await realpath(path.dirname(source));
    if (isInside(root, target))
      throw snapshotError(`The skill package contains the run archive: ${source}`);
    let digest = packages.get(root);
    if (!digest) {
      const copy = await readPackage(root, { allowLinks: true, retain: () => true });
      digest = copy.digest;
      if (!digests.has(digest)) {
        await writePackage(path.join(target, digest), copy.entries);
        digests.add(digest);
      }
      packages.set(root, digest);
    }
    nodes.push({ id, source, digest });
  }
  return nodes;
}

async function writeManifest(root, flow, nodes, capturedOnResume) {
  const manifest = { version: skillSnapshotsVersion, workflowDigest: workflowDigest(flow), capturedOnResume, nodes };
  const bytes = JSON.stringify(manifest, null, 2) + "\n";
  await writeFile(path.join(root, manifestName), bytes, { flag: "wx", mode: 0o444 });
  return sha256(bytes);
}

export async function writeSkillSnapshots(dir, flow, sources, replayFromDir) {
  const target = path.join(await realpath(dir), snapshotFolder);
  await mkdir(target);
  const nodes = replayFromDir
    ? await fromArchive(await realpath(replayFromDir), flow, target)
    : await fromSources(flow, sources, target);
  return writeManifest(target, flow, nodes, false);
}

export async function captureLegacySkills(dir, flow, sources) {
  dir = await realpath(dir);
  const previous = await storedWorkflow(dir);
  if (previous.skillSnapshotsVersion !== undefined)
    throw snapshotError("This session requires its original skill snapshots.");
  const existing = await loadManifest(dir, previous);
  if (existing) {
    for (const digest of existing.digests) await checkedPackage(existing, digest);
    return;
  }
  if (JSON.stringify(skillIds(flow)) !== JSON.stringify(skillIds(previous)))
    throw snapshotError("The skills for this older run do not match its archived workflow.");
  const staging = await mkdtemp(path.join(dir, ".pending-skills-"));
  try {
    const nodes = await fromSources(flow, sources, staging);
    await writeManifest(staging, previous, nodes, true);
    try {
      await rename(staging, path.join(dir, snapshotFolder));
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
      const winner = await loadManifest(dir, previous);
      if (!winner) throw error;
      for (const digest of winner.digests) await checkedPackage(winner, digest);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function capturedSkill(dir, nodeId) {
  dir = await realpath(dir);
  const snapshots = await loadManifest(dir, await storedWorkflow(dir));
  const entry = snapshots?.nodes.get(nodeId);
  if (!entry) return null;
  const { root, entries } = await checkedPackage(snapshots, entry.digest, (name) => name === "SKILL.md");
  const content = entries.find(({ name }) => name === "SKILL.md").bytes.toString("utf8");
  return { path: path.join(root, "SKILL.md"), content, source: entry.source, digest: entry.digest };
}

export async function canReplaySkillSnapshots(dir, flow) {
  if (flow.skillSnapshotsVersion !== skillSnapshotsVersion) return false;
  try {
    const snapshots = await loadManifest(await realpath(dir), flow);
    for (const digest of snapshots.digests) await checkedPackage(snapshots, digest);
    return true;
  } catch {
    return false;
  }
}

export async function archivedSkillFiles(dir) {
  dir = await realpath(dir);
  const snapshots = await loadManifest(dir, await storedWorkflow(dir));
  if (!snapshots) return [];
  const entries = [{ name: `${snapshotFolder}/${manifestName}`, bytes: snapshots.bytes, bits: 0 }];
  for (const digest of snapshots.digests) {
    const prefix = `${snapshotFolder}/${digest}`;
    const copy = await checkedPackage(snapshots, digest, () => true);
    entries.push({ name: prefix, directory: true });
    for (const entry of copy.entries) entries.push({ ...entry, name: prefix + "/" + entry.name });
  }
  return entries;
}
