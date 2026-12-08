import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { hasLegacyDefinitions, normalizeDefinition } from "./skill-definitions.js";

const root = fileURLToPath(new URL("./workflows/", import.meta.url));
const workflowId = /^[a-z0-9][a-z0-9-]{0,79}$/;

async function readLatestRevision(id) {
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

export async function readWorkflow(id) {
  for (;;) {
    const current = await readLatestRevision(id);
    if (!hasLegacyDefinitions(current.flow)) return current;
    const flow = await normalizeDefinition(current.flow);
    if (isDeepStrictEqual(current.flow, flow)) return current;
    const record = { ...current, flow, revision: current.revision + 1 };
    try {
      await publishRevision(id, record);
      return record;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Another process migrated or saved this revision. Use the newer definition.
    }
  }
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

async function publishRevision(id, record) {
  const directory = path.join(root, id);
  await mkdir(directory, { recursive: true });
  await writeRevision(path.join(directory, record.revision + ".json"), record);
}

export async function saveWorkflow(name, flow, id, expectedRevision) {
  if (!id) {
    id = randomUUID();
    const definition = await normalizeDefinition(flow);
    await mkdir(root, { recursive: true });
    await writeRevision(path.join(root, id + ".json"), { name, flow: definition, revision: 1 });
    return { id, revision: 1 };
  }
  const conflict = () => Object.assign(new Error("A newer revision was saved. Reload it, or use Save as to keep your changes separately."), { status: 409, category: "workflow-revision" });
  const current = await readLatestRevision(id);
  if (current.revision !== expectedRevision) throw conflict();
  const revision = current.revision + 1;
  const definition = await normalizeDefinition(flow);
  try {
    await publishRevision(id, { name, flow: definition, revision });
  } catch (error) {
    if (error.code === "EEXIST") throw conflict();
    throw error;
  }
  return { id, revision };
}
