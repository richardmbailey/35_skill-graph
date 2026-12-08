import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { librarySkillPath } from "./skill-definitions.js";
import { isControlBlock } from "./public/provider-config.js";

// A dependency is a library package used by a skill, without its own graph step.
async function dependenciesOf(file) {
  const metadata = path.join(path.dirname(file), ".skill-graph.json");
  const entry = await lstat(metadata).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return [];
  if (!entry.isFile()) throw Error("Expected a regular skill metadata file at " + metadata);
  const { dependencies = [] } = JSON.parse(await readFile(metadata, "utf8"));
  if (!Array.isArray(dependencies) || dependencies.some(id => typeof id !== "string" || !id))
    throw Error("Invalid skill dependencies in " + metadata);
  return dependencies;
}

export async function resolveRunSources(flow, includeDependencies = true) {
  delete flow.skillDependencies;
  const sources = new Map();
  const files = new Map();
  async function resolve(id) {
    if (!files.has(id)) files.set(id, await librarySkillPath(id));
    return files.get(id);
  }
  const dependencies = new Map();
  const reserved = new Set(flow.skills.map(skill => skill.id));
  async function collect(id, found) {
    if (found.has(id)) return;
    found.add(id);
    const file = await resolve(id);
    if (!dependencies.has(id)) dependencies.set(id, await dependenciesOf(file));
    for (const child of dependencies.get(id)) await collect(child, found);
  }
  const captured = new Map();
  const records = [];
  for (const skill of flow.skills.filter(node => !isControlBlock(node))) {
    if (skill.skillPath) throw Object.assign(Error(`Import the source for “${skill.name}” in Skill library settings before running this workflow.`), {status: 409});
    sources.set(skill.id, await resolve(skill.librarySkill));
    if (!includeDependencies) continue;
    const found = new Set();
    await collect(skill.librarySkill, found);
    found.delete(skill.librarySkill);
    for (const id of found) {
      let item = captured.get(id);
      if (!item) {
        let key = "@dependency/" + id;
        while (reserved.has(key)) key = "@" + key;
        reserved.add(key);
        item = {librarySkill: id, key, steps: []};
        captured.set(id, item);
        records.push(item);
        sources.set(key, files.get(id));
      }
      item.steps.push(skill.id);
    }
  }
  if (records.length) flow.skillDependencies = records;
  return sources;
}
