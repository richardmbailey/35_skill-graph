import { scanGraph, writeConnections } from "./run-connections.js";
import { validArtifactPath } from "./public/output-requirements.js";
import { constants } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runStatus } from "./public/run-status.js";
import { randomUUID } from "node:crypto";
import yazl from "yazl";
import { archivedPromptFiles } from "./prompt-records.js";
import { archivedSkillFiles, canReplaySkillSnapshots, skillSnapshotsVersion, writeSkillSnapshots } from "./skill-snapshots.js";

const root = fileURLToPath(new URL("./sessions/", import.meta.url));
const sessionPattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z_[a-f0-9-]{36}$/;

export async function createSession(flow, sources = new Map(), replayFromDir) {
  await mkdir(root, { recursive: true });
  const id = new Date().toISOString().replaceAll(":", "-") + "_" + randomUUID();
  const staging = await mkdtemp(path.join(root, ".pending-session-"));
  try {
    const storedFlow = { ...flow, skillSnapshotsVersion };
    storedFlow.skillSnapshotsDigest = await writeSkillSnapshots(staging, storedFlow, sources, replayFromDir);
    await writeFile(path.join(staging, "workflow.json"), JSON.stringify(storedFlow, null, 2));
    await writeConnections(path.join(staging, "connections.json"), scanGraph(flow));
    await rename(staging, path.join(root, id));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return id;
}
export async function listSessions() {
  await mkdir(root, { recursive: true });
  return (await readdir(root))
    .filter((id) => sessionPattern.test(id))
    .sort()
    .reverse();
}

export async function sessionDirectory(id) {
  if (typeof id !== "string" || !sessionPattern.test(id))
    throw new Error("Invalid session ID.");
  const dir = path.join(root, id);
  if (!(await lstat(dir)).isDirectory())
    throw new Error("Session folder is missing.");
  return dir;
}

function artifactPath(name) {
  if (!validArtifactPath(name)) {
    throw new Error("Codex returned an invalid artifact filename.");
  }
  return name;
}

async function workspaceExecuteBits(workspace, relative, size, readExpected) {
  const source = path.join(workspace, relative);
  try {
    const candidate = await lstat(source);
    if (!candidate.isFile() || !(candidate.mode & 0o111) || candidate.size !== size || await realpath(source) !== source)
      return 0;
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (opened.dev !== candidate.dev || opened.ino !== candidate.ino || opened.size !== size || await realpath(source) !== source)
        return 0;
      const expected = await readExpected();
      return (await handle.readFile()).equals(expected) ? opened.mode & 0o111 : 0;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) return 0;
    throw error;
  }
}

export async function readRun(dir, { checkReplay = true } = {}) {
  const storedFlow = JSON.parse(
    await readFile(path.join(dir, "workflow.json"), "utf8"),
  );
  const { skillSnapshotsVersion: _version, skillSnapshotsDigest: _digest, ...flow } = storedFlow;
  const folders = (await readdir(dir))
    .filter((s) => /^step-\d+$/.test(s))
    .sort();
  const history = await Promise.all(
    folders.map(async (folder) =>
      JSON.parse(await readFile(path.join(dir, folder, "step.json"), "utf8")),
    ),
  );
  return {
    flow, history,
    ...(checkReplay && { canReplay: await canReplaySkillSnapshots(dir, storedFlow) }),
  };
}

export async function readRunDiagnostics(dir) {
  const readOptional = (name) => readFile(path.join(dir, name), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const [preflight, failures] = await Promise.all([
    readOptional("preflight.json"),
    readOptional("failures.jsonl"),
  ]);
  return {
    ...(preflight && { preflight: JSON.parse(preflight) }),
    ...(failures && { failures: failures.trim().split("\n").map(JSON.parse) }),
  };
}

export function recordRunFailure(dir, number, error, category) {
  return appendFile(path.join(dir, "failures.jsonl"),
    JSON.stringify({ number, time: new Date().toISOString(), error, category }) + "\n");
}
export async function saveStep(dir, record, reply, archivedExecuteBits = new Map()) {
  const name = "step-" + String(record.number).padStart(5, "0");
  const workspace = path.join(await realpath(dir), "workspace");
  const staging = await mkdtemp(path.join(dir, ".pending-"));
  try {
    const files = [];
    const executeBits = [];
    for (const file of reply.files) {
      const relative = artifactPath(file.path);
      if (
        typeof file.content !== "string" ||
        !["base64", "utf8"].includes(file.encoding)
      )
        throw new Error("Invalid artifact content.");
      const bytes = Buffer.from(file.content, file.encoding);
      if (
        file.encoding === "base64" &&
        bytes.toString("base64") !== file.content.replace(/\s/g, "")
      )
        throw new Error("Incomplete binary artifact.");
      const target = path.join(staging, "files", relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
      const bits = archivedExecuteBits.get(relative) ?? await workspaceExecuteBits(workspace, relative, bytes.length, () => bytes);
      if (bits) {
        await chmod(target, ((await stat(target)).mode & 0o666) | bits);
        executeBits.push([relative, bits]);
      }
      files.push(relative);
    }
    record.files = files;
    record.fileExecuteBits = Object.fromEntries(executeBits);
    record.textFiles = reply.files
      .filter((f) => f.encoding === "utf8")
      .map((f) => f.path);
    await writeFile(
      path.join(staging, "step.json"),
      JSON.stringify(record, null, 2),
    );
    await rename(staging, path.join(dir, name));
    return record;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
export async function downloadSession(id, res) {
  const dir = await sessionDirectory(id);
  const { flow, history } = await readRun(dir, { checkReplay: false });
  const { preflight, failures } = await readRunDiagnostics(dir);
  const skillFiles = await archivedSkillFiles(dir);
  const workspace = path.join(await realpath(dir), "workspace");
  const steps = [];
  for (const step of history) {
    const folder = "step-" + String(step.number).padStart(5, "0");
    const files = [];
    for (const name of step.files) {
      const file = artifactPath(name);
      const source = path.join(dir, folder, "files", file);
      const { mode, size } = await stat(source);
      const bits = step.fileExecuteBits
        ? step.fileExecuteBits[file] & 0o111
        : (mode & 0o111) || await workspaceExecuteBits(workspace, file, size, () => readFile(source));
      files.push({ file, source, options: { mode: (mode & 0o100666) | bits } });
    }
    steps.push({ step, folder, files });
  }
  const zip = new yazl.ZipFile();
  const latest = new Map();
  const trace = ["# Skill-graph run", runStatus(history.at(-1)), flow.goal];
  zip.addFile(path.join(dir, "workflow.json"), id + "/workflow.json");
  for (const { name, directory, bytes, bits } of skillFiles) {
    if (directory) zip.addEmptyDirectory(id + "/" + name);
    else zip.addBuffer(bytes, id + "/" + name, { mode: 0o100444 | bits });
  }
  // Older archives may predate connection records.
  const batches = await readdir(path.join(dir, "trials")).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const relative of ["connections.json", ...batches.filter(b => /^step-\d+$/.test(b)).map(b => "trials/" + b + "/connections.json")]) {
    const source = path.join(dir, relative);
    const exists = await stat(source).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (exists?.isFile()) zip.addFile(source, id + "/" + relative);
  }
  if (preflight) zip.addFile(path.join(dir, "preflight.json"), id + "/preflight.json");
  if (failures) zip.addFile(path.join(dir, "failures.jsonl"), id + "/failures.jsonl");
  for (const { step, folder, files } of steps) {
    trace.push("## " + step.number + ". " + step.name + "\n\n" + step.message);
    if (step.isolatedTest) {
      const { status, message, output } = step.isolatedTest;
      trace.push([`Isolated tests · ${status} · ${message}`, output].filter(Boolean).join("\n\n"));
    }
    zip.addFile(
      path.join(dir, folder, "step.json"),
      id + "/" + folder + "/step.json",
    );
    for (const { file, source, options } of files) {
      zip.addFile(source, id + "/" + folder + "/files/" + file, options);
      latest.set(file, { source, options });
    }
  }
  for (const [name, { source, options }] of latest)
    zip.addFile(source, id + "/output/" + name, options);
  for (const file of await archivedPromptFiles(dir))
    zip.addFile(file, id + "/" + path.relative(dir, file));
  zip.addBuffer(Buffer.from(trace.join("\n\n")), id + "/run.md");
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": 'attachment; filename="' + id + '.zip"',
    "Cache-Control": "no-store",
  });
  zip.on("error", (error) => res.destroy(error));
  zip.outputStream.pipe(res);
  zip.end();
}
