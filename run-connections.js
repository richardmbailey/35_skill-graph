import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isControlBlock, isPromptMessage, usesSkillOutcome, rewriteRoute } from "./public/provider-config.js";

export function downstreamOutcomeRoutes(routes, nodes, edges) {
  const outcomes = new Map();
  for (const { id } of routes) {
    let target = id;
    const seen = new Set();
    while (isPromptMessage(nodes.get(target)) && !seen.has(target)) {
      seen.add(target);
      target = edges.find(([from]) => from === target)?.[1];
    }
    if (usesSkillOutcome(nodes.get(target))) {
      for (const [from, to, outcome] of edges) {
        if (from === target) outcomes.set(JSON.stringify([from, to, outcome]), { gate: from, outcome, to, name: nodes.get(to).name });
      }
    }
  }
  return [...outcomes.values()];
}

export function scanGraph(flow) {
  const nodes = new Map(flow.skills.map(s => [s.id, s]));
  const reference = id => ({ id, name: nodes.get(id).name });
  const entries = flow.skills.map(skill => {
    const incoming = flow.edges.filter(([, to]) => to === skill.id).map(([from]) => reference(from));
    if (skill.id === flow.entry) incoming.unshift({ id: "initial-prompt", name: "Initial prompt" });
    const routes = flow.edges.filter(([from]) => from === skill.id).map(([, id, when, action]) =>
      ({ ...reference(id), when, ...(action === rewriteRoute && { rewrite: true }) }));
    const branches = downstreamOutcomeRoutes(routes, nodes, flow.edges);
    const boards = flow.boards?.filter(b => b.skills.includes(skill.id)).map(b => ({
      id: b.id, name: b.name, skills: b.skills, members: b.skills.map(reference), file: "board-posts/" + b.id + ".md",
    }));
    const guarded = Boolean(flow.runOptions?.pauseOnRepeat && routes.length > 1);
    const requiredFields = ["message", "files", "nextSkill"];
    if (branches.length) requiredFields.push("outcome");
    if (guarded) requiredFields.push("blocker");
    return [skill.id, {
      ...reference(skill.id), kind: skill.kind ?? "skill", incoming, routes, branches, boards,
      requiredFields: isControlBlock(skill) ? [] : requiredFields,
      requiredFiles: skill.requiredFiles ?? [], requireBoardPost: Boolean(skill.requireBoardPost),
      parallelTrials: Boolean(skill.parallelTrials), independentReview: Boolean(skill.independentReview),
    }];
  });
  return { version: 1, entry: flow.entry, nodes: Object.fromEntries(entries) };
}

// Publish complete JSON so readers never see a partially written graph or batch.
export async function writeConnections(file, data) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readConnections(dir, flow) {
  const file = path.join(dir, "connections.json");
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeConnections(file, scanGraph(flow));
    return JSON.parse(await readFile(file, "utf8"));
  }
}
