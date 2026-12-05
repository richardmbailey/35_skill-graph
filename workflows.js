import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./workflows/", import.meta.url));
const workflowId = /^[a-z0-9][a-z0-9-]{0,79}$/;

export async function readWorkflow(id) {
  if (!workflowId.test(id))
    throw Object.assign(new Error("Workflow not found."), { status: 404 });
  const first = JSON.parse(await readFile(path.join(root, id + ".json"), "utf8"));
  const directory = path.join(root, id);
  const revisions = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const latest = Math.max(1, ...revisions.filter((name) => /^\d+\.json$/.test(name)).map((name) => Number.parseInt(name, 10)));
  if (latest === 1) return { ...first, revision: 1 };
  return JSON.parse(await readFile(path.join(directory, latest + ".json"), "utf8"));
}

export async function listWorkflows() {
  await mkdir(root, { recursive: true });
  const ids = (await readdir(root))
    .filter((file) => file.endsWith(".json") && workflowId.test(file.slice(0, -5)))
    .map((file) => file.slice(0, -5));
  const workflows = await Promise.all(ids.map(async (id) => {
    const { name, revision } = await readWorkflow(id);
    return { id, name, revision };
  }));
  return workflows.sort((a, b) => a.name.localeCompare(b.name));
}

async function writeRevision(file, record) {
  const draft = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    await writeFile(draft, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
    // A published revision is immutable, including when two app processes save at once.
    await link(draft, file);
  } finally {
    await rm(draft, { force: true });
  }
}

export async function saveWorkflow(name, flow, id, expectedRevision) {
  if (!id) {
    id = randomUUID();
    await mkdir(root, { recursive: true });
    await writeRevision(path.join(root, id + ".json"), { name, flow, revision: 1 });
    return { id, revision: 1 };
  }
  const conflict = () => Object.assign(new Error("A newer revision was saved. Reload it, or use Save as to keep your changes separately."), { status: 409 });
  const current = await readWorkflow(id);
  if (current.revision !== expectedRevision) throw conflict();
  const revision = current.revision + 1;
  const directory = path.join(root, id);
  await mkdir(directory, { recursive: true });
  try {
    await writeRevision(path.join(directory, revision + ".json"), { name, flow, revision });
  } catch (error) {
    if (error.code === "EEXIST") throw conflict();
    throw error;
  }
  return { id, revision };
}
