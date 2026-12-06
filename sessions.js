import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import yazl from "yazl";
import { archivedPromptFiles } from "./prompt-records.js";

const root = fileURLToPath(new URL("./sessions/", import.meta.url));
const sessionPattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z_[a-f0-9-]{36}$/;

export async function createSession(flow) {
  await mkdir(root, { recursive: true });
  const id = new Date().toISOString().replaceAll(":", "-") + "_" + randomUUID();
  const dir = path.join(root, id);
  await mkdir(dir);
  await writeFile(
    path.join(dir, "workflow.json"),
    JSON.stringify(flow, null, 2),
  );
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
  if (!(await stat(dir)).isDirectory())
    throw new Error("Session folder is missing.");
  return dir;
}

function artifactPath(name) {
  if (
    typeof name !== "string" ||
    !name.length ||
    name.length > 400 ||
    name
      .split("/")
      .some(
        (s) =>
          !s ||
          s === "." ||
          s === ".." ||
          s.length > 140 ||
          /[\\:*?"<>|\x00-\x1f]/.test(s),
      )
  ) {
    throw new Error("Codex returned an invalid artifact filename.");
  }
  return name;
}

export async function readRun(dir) {
  const flow = JSON.parse(
    await readFile(path.join(dir, "workflow.json"), "utf8"),
  );
  const folders = (await readdir(dir))
    .filter((s) => /^step-\d+$/.test(s))
    .sort();
  const history = await Promise.all(
    folders.map(async (folder) =>
      JSON.parse(await readFile(path.join(dir, folder, "step.json"), "utf8")),
    ),
  );
  return { flow, history };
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
export async function saveStep(dir, record, reply) {
  const name = "step-" + String(record.number).padStart(5, "0");
  const staging = await mkdtemp(path.join(dir, ".pending-"));
  try {
    const files = [];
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
      files.push(relative);
    }
    record.files = files;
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
  const { flow, history } = await readRun(dir);
  const { preflight, failures } = await readRunDiagnostics(dir);
  const zip = new yazl.ZipFile();
  const latest = new Map();
  const trace = ["# Skill-graph run", flow.goal];
  zip.addFile(path.join(dir, "workflow.json"), id + "/workflow.json");
  if (preflight) zip.addFile(path.join(dir, "preflight.json"), id + "/preflight.json");
  if (failures) zip.addFile(path.join(dir, "failures.jsonl"), id + "/failures.jsonl");
  for (const step of history) {
    const folder = "step-" + String(step.number).padStart(5, "0");
    trace.push("## " + step.number + ". " + step.name + "\n\n" + step.message);
    if (step.isolatedTest) {
      const { status, message, output } = step.isolatedTest;
      trace.push([`Isolated tests · ${status} · ${message}`, output].filter(Boolean).join("\n\n"));
    }
    zip.addFile(
      path.join(dir, folder, "step.json"),
      id + "/" + folder + "/step.json",
    );
    for (const file of step.files) {
      const source = path.join(dir, folder, "files", file);
      zip.addFile(source, id + "/" + folder + "/files/" + file);
      latest.set(file, source);
    }
  }
  for (const [name, source] of latest)
    zip.addFile(source, id + "/output/" + name);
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
