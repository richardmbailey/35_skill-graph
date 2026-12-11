import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { installedSkills } from "./skill-catalog.js";
import { libraryElements } from "./public/library-elements.js";
import { canvasBoards } from "./public/message-board.js";
import { legacyPathSkillId, validLibraryId } from "./skill-definitions.js";
import { readPackage, writePackage } from "./skill-snapshots.js";

const metadataName = ".skill-graph.json";
const sourceIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const packageIdPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const includePackageEntry = name => !name.split("/").some(part => part.toLowerCase() === ".git");
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const hashRecord = (record) => hash(JSON.stringify(record));
const isWithin = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function statIfPresent(file) {
  try {
    return await lstat(file);
  } catch (problem) {
    if (problem.code !== "ENOENT") throw problem;
    return null;
  }
}

async function readJson(file, fallback) {
  const info = await statIfPresent(file);
  if (!info) return fallback;
  if (!info.isFile()) throw error(`Expected a regular file at ${file}.`, 409);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (problem) {
    if (problem.code === "ENOENT") return fallback;
    throw problem;
  }
}

async function atomicJson(file, value) {
  const temp = path.join(path.dirname(file), `.${randomUUID()}.json`);
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (problem) {
    if (problem.code === "ESRCH") return false;
    if (problem.code === "EPERM") return true;
    throw problem;
  }
}

export async function acquireDirectoryLock(directory, {busyMessage} = {}) {
  const name = `${process.pid}-${randomUUID()}`;
  const entry = path.join(directory, name);
  const deadline = Date.now() + 30000;
  const readTicket = async (other) => readJson(path.join(directory, other, "ticket"), null);
  const contenders = async () => {
    const entries = [];
    for (const other of await readdir(directory)) {
      if (other === name || !/^\d+-[a-f0-9-]{36}$/.test(other)) continue;
      const pid = Number(other.split("-")[0]);
      if (processExists(pid)) entries.push(other);
      else await rm(path.join(directory, other), { recursive: true, force: true });
    }
    return entries;
  };
  const release = () => rm(entry, { recursive: true, force: true });
  await mkdir(entry, { mode: 0o700 });
  try {
    // Announce the request before choosing a ticket. A missing ticket is a request
    // still choosing its order. Since each process owns a unique entry, dead
    // requests can be removed without clearing another server's active lock.
    let ticket = 1;
    for (const other of await contenders()) ticket = Math.max(ticket, (await readTicket(other) ?? 0) + 1);
    await atomicJson(path.join(entry, "ticket"), ticket);
    for (const other of await contenders()) {
      while (true) {
        const otherTicket = await readTicket(other);
        if (otherTicket === null) {
          if (!(await statIfPresent(path.join(directory, other))) || !processExists(Number(other.split("-")[0]))) break;
        } else if (otherTicket > ticket || (otherTicket === ticket && other > name)) {
          break;
        } else if (busyMessage) {
          throw error(busyMessage, 409);
        }
        if (Date.now() > deadline) throw error("The skill library is busy. Try again when the current operation finishes.", 503);
        await setTimeout(25);
      }
    }
    return release;
  } catch (problem) {
    await release();
    throw problem;
  }
}

async function directPackage(directory, allowLink = false) {
  const entry = await statIfPresent(path.join(directory, "SKILL.md"));
  return entry?.isFile() || (allowLink && entry?.isSymbolicLink()) || false;
}

async function findPackages(folder, forbidden, warnings) {
  const packages = [];
  async function visit(directory, canonical) {
    if (forbidden(canonical)) return;
    if (await directPackage(canonical, true)) {
      packages.push({ directory: canonical, sourcePath: path.join(directory, "SKILL.md") });
      return;
    }
    const entries = await readdir(canonical, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".skill-graph") continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = path.join(canonical, entry.name);
      const selected = path.join(directory, entry.name);
      try {
        const resolved = await realpath(child);
        if (forbidden(resolved)) continue;
        if (entry.isSymbolicLink()) {
          // Installed collections frequently symlink individual packages. The link
          // itself may identify a skill, but cannot open another collection tree.
          if ((await lstat(resolved)).isDirectory() && await directPackage(resolved, true)) {
            packages.push({ directory: resolved, sourcePath: path.join(selected, "SKILL.md") });
          }
        } else if (resolved === child) await visit(selected, resolved);
      } catch (problem) {
        warnings.push(`Could not inspect ${selected}: ${problem.message}`);
      }
    }
  }
  const canonical = await realpath(folder);
  if (forbidden(canonical)) throw error("Choose a folder outside the project skill library and its private settings.");
  await visit(folder, canonical);
  return packages;
}

function metadata(bytes) {
  if (!bytes) return {};
  const value = JSON.parse(bytes.toString("utf8"));
  if (!object(value) || (value.toolAccess !== undefined && typeof value.toolAccess !== "boolean") ||
      (value.legacyPaths !== undefined && (!Array.isArray(value.legacyPaths) ||
        value.legacyPaths.some(alias => typeof alias !== "string" || !/^legacy-path-[a-z0-9-]+$/.test(alias))))) {
    throw error(`Invalid skill package metadata in ${metadataName}.`);
  }
  return value;
}

function withMetadata(entries, value) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
  return [
    ...entries.filter(entry => entry.name !== metadataName),
    { name: metadataName, bytes, bits: 0 },
  ];
}

function skillDescription(markdown) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  const description = /^description:[ \t]*(.*)$/m.exec(header?.[1] ?? "")?.[1].trim();
  if (!description || /^[>|]/.test(description)) return undefined;
  try {
    return description.startsWith('"') ? JSON.parse(description) : description.replace(/^'(.*)'$/, "$1");
  } catch {
    return description;
  }
}

function updateIds(value) {
  if (!Array.isArray(value) || !value.every(validLibraryId))
    throw error("Supply a list of valid skill IDs.");
  return [...new Set(value)];
}

export function createSkillLibrary(projectRoot, { discoverInstalled = installedSkills, home = homedir() } = {}) {
  projectRoot = realpathSync(projectRoot);
  const privateDirectory = path.join(projectRoot, ".skill-graph");
  const lockDirectory = path.join(privateDirectory, "locks");
  const skillDirectory = path.join(projectRoot, "skills");
  const stateFile = path.join(privateDirectory, "library.json");
  const journalFile = path.join(privateDirectory, "library-pending.json");
  const codexHome = path.isAbsolute(process.env.CODEX_HOME ?? "") ? process.env.CODEX_HOME : path.join(home, ".codex");
  const defaults = [
    { id: "codex", label: "Codex user skills", path: path.join(codexHome, "skills"), enabled: true },
    { id: "claude", label: "Claude user skills", path: path.join(home, ".claude", "skills"), enabled: true },
    { id: "user-agents", label: "Shared user agent skills", path: path.join(home, ".agents", "skills"), enabled: true },
    { id: "project-agents", label: "Project agent skills", path: path.join(projectRoot, ".agents", "skills"), enabled: true },
    { id: "codex-installed", label: "Codex installed and plugin skills", enabled: true },
  ];

  async function directoryRoot(dir) {
    if (!(await lstat(dir)).isDirectory()) throw error(`Expected a directory at ${dir}.`, 409);
    return realpath(dir);
  }

  async function readState() {
    const saved = await readJson(stateFile, {});
    return {
      sources: saved.sources ?? defaults,
      hidden: saved.hidden ?? ["build", "test", "deliver"],
      hiddenElements: saved.hiddenElements ?? [],
      excluded: saved.excluded ?? [],
      imports: Object.assign(Object.create(null), saved.imports),
      kept: Object.assign(Object.create(null), saved.kept),
    };
  }

  async function readLocal(id, root) {
    const folder = path.join(root, id);
    const entry = await statIfPresent(folder);
    if (!entry) return null;
    if (!entry.isDirectory() || !await directPackage(folder))
      throw error(`${folder} is already in use and is not a regular skill package.`, 409);
    return readPackage(folder, { retain: name => name === metadataName });
  }

  async function recoverPublication(root) {
    const pending = await readJson(journalFile, null);
    if (!pending) return;
    const { id, stageName, after, record } = pending;
    if (!packageIdPattern.test(id) || !/^stage-[a-zA-Z0-9]+$/.test(stageName))
      throw error("The skill library has an invalid pending publication.", 409);
    const stage = path.join(privateDirectory, stageName);
    const draft = path.join(stage, "package");
    const backup = path.join(stage, "previous");
    const destination = path.join(root, id);
    const local = await readLocal(id, root);
    if (await statIfPresent(draft)) {
      if (await statIfPresent(backup)) {
        if (local) throw error(`Could not restore skill “${id}” because the destination changed during import.`, 409);
        await rename(backup, destination);
      }
    } else if (local?.digest === after) {
      const state = await readState();
      if (record) state.imports[id] = record;
      else delete state.imports[id];
      await atomicJson(stateFile, state);
    } else {
      throw error(`Could not verify the published skill “${id}”. Its previous copy is in ${stage}.`, 409);
    }
    await rm(journalFile, { force: true });
    await rm(stage, { recursive: true, force: true });
  }

  async function withLibraryLock(callback) {
    await mkdir(privateDirectory, { mode: 0o700, recursive: true });
    await directoryRoot(privateDirectory);
    await mkdir(lockDirectory, { mode: 0o700, recursive: true });
    await directoryRoot(lockDirectory);
    const release = await acquireDirectoryLock(lockDirectory);
    try {
      const root = await directoryRoot(skillDirectory);
      await recoverPublication(root);
      return await callback(root);
    } finally {
      await release();
    }
  }

  async function toolAccess(id, root = skillDirectory) {
    if (!validLibraryId(id)) return false;
    const directory = path.join(root, id);
    if (!(await statIfPresent(directory))?.isDirectory()) return false;
    const file = path.join(directory, metadataName);
    if (!(await statIfPresent(file))?.isFile()) return false;
    try {
      return metadata(await readFile(file)).toolAccess === true;
    } catch (problem) {
      if (problem instanceof SyntaxError || problem.status === 400) return false;
      throw problem;
    }
  }

  async function settings(root) {
    const { sources, hidden, hiddenElements, excluded, imports } = await readState();
    const skills = [];
    for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const id = entry.name;
      const folder = path.join(root, id);
      if (!entry.isDirectory() || !validLibraryId(id) || !await directPackage(folder)) continue;
      const origin = imports[id]?.label;
      skills.push({
        id,
        ...(origin && { origin }),
        description: skillDescription(await readFile(path.join(folder, "SKILL.md"), "utf8")),
        toolAccess: await toolAccess(id, root),
      });
    }
    return { sources, hidden, hiddenElements, excluded, skills };
  }

  async function hiddenWorkflowItems(flow, boards = canvasBoards(flow)) {
    const { hidden, hiddenElements } = await readState();
    const skills = new Set(flow.skills.map(step => step.librarySkill));
    for (const dependency of flow.skillDependencies ?? []) skills.add(dependency.librarySkill);
    const elements = new Set(flow.skills.map(step => step.kind));
    elements.add("initial-prompt");
    if (boards.length) elements.add("message-board");
    return {
      skills: hidden.filter(id => skills.has(id)),
      elements: hiddenElements.filter(id => elements.has(id)),
    };
  }

  async function validateSources(sources, root) {
    if (!Array.isArray(sources)) throw error("Supply a list of skill import sources.");
    const seen = new Set();
    const validated = [];
    for (const source of sources) {
      if (!object(source) || typeof source.id !== "string" || !sourceIdPattern.test(source.id) ||
          seen.has(source.id) || typeof source.enabled !== "boolean")
        throw error("Each skill import source needs a unique ID and enabled setting.");
      seen.add(source.id);
      const builtIn = defaults.find(item => item.id === source.id);
      // Keep the source type and standard paths tied to the local machine.
      if (builtIn) {
        validated.push({ ...builtIn, enabled: source.enabled });
        continue;
      }
      if (typeof source.label !== "string" || !source.label.trim() || source.label.length > 128 ||
          typeof source.path !== "string" || !path.isAbsolute(source.path) || source.path.includes("\0"))
        throw error("Each custom skill source needs a label and an absolute folder path.");
      const folder = path.normalize(source.path);
      const resolved = await realpath(folder).catch(problem => {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(problem.code)) return folder;
        throw problem;
      });
      if (isWithin(root, resolved) || isWithin(privateDirectory, resolved))
        throw error("Choose a folder outside the project skill library and its private settings.");
      validated.push({ id: source.id, label: source.label.trim(), path: folder, enabled: source.enabled });
    }
    return validated;
  }

  async function updateLibrarySettings(changes) {
    if (!object(changes)) throw error("Supply skill library settings.");
    return withLibraryLock(async root => {
      const state = await readState();
      if (changes.sources !== undefined) state.sources = await validateSources(changes.sources, root);
      if (changes.hidden !== undefined) state.hidden = updateIds(changes.hidden);
      if (changes.hiddenElements !== undefined) {
        if (!Array.isArray(changes.hiddenElements) || !changes.hiddenElements.every(id => typeof id === "string" && Object.hasOwn(libraryElements, id)))
          throw error("Choose elements from the Elements menu.");
        state.hiddenElements = [...new Set(changes.hiddenElements)];
      }
      if (changes.excluded !== undefined) state.excluded = updateIds(changes.excluded);
      await atomicJson(stateFile, state);
      return settings(root);
    });
  }

  async function publish(root, id, entries, before, record) {
    const stage = await mkdtemp(path.join(privateDirectory, "stage-"));
    const draft = path.join(stage, "package");
    const destination = path.join(root, id);
    let journalReady = false;
    try {
      await writePackage(draft, entries, { writable: true });
      const after = (await readPackage(await realpath(draft))).digest;
      const previous = (await readLocal(id, root))?.digest ?? null;
      if (previous !== before) throw error(`Skill “${id}” changed while the import was being prepared.`, 409);
      await atomicJson(journalFile, {
        stageName: path.basename(stage), id, after, record: record && { ...record, digest: after },
      });
      journalReady = true;
      if (before !== null) {
        const backup = path.join(stage, "previous");
        await rename(destination, backup);
        if ((await readPackage(await realpath(backup))).digest !== before)
          throw error(`Skill “${id}” changed during publication.`, 409);
      }
      if (await statIfPresent(destination)) throw error(`Skill “${id}” appeared during import.`, 409);
      await rename(draft, destination);
      await recoverPublication(root);
      return after;
    } catch (problem) {
      if (journalReady) await recoverPublication(root);
      else await rm(stage, { recursive: true, force: true });
      throw problem;
    }
  }

  async function sourceCandidates(sources, root, excluded, warnings) {
    const groups = new Map();
    const libraryNames = new Map((await readdir(root)).sort().map(name => [name.toLowerCase(), name]));
    const forbidden = (folder) => isWithin(root, folder) || isWithin(privateDirectory, folder) || isWithin(path.join(projectRoot, "sessions"), folder);
    for (const source of sources.filter(item => item.enabled)) {
      let packages;
      try {
        if (source.path) packages = await findPackages(source.path, forbidden, warnings);
        else {
          packages = [];
          for (const { path: sourcePath } of await discoverInstalled(projectRoot)) {
            try {
              if (typeof sourcePath !== "string" || !path.isAbsolute(sourcePath) || path.basename(sourcePath) !== "SKILL.md") continue;
              const directory = await realpath(path.dirname(sourcePath));
              if (!forbidden(directory)) packages.push({ directory, sourcePath });
            } catch (problem) {
              warnings.push(`Could not inspect ${sourcePath}: ${problem.message}`);
            }
          }
        }
      } catch (problem) {
        warnings.push(`${source.label}: ${problem.message}`);
        continue;
      }
      for (const { directory, sourcePath } of packages) {
        const sourceName = path.basename(path.dirname(sourcePath));
        if (!packageIdPattern.test(sourceName)) {
          warnings.push(`Skipped ${sourcePath} because its folder name is not a valid library skill ID.`);
          continue;
        }
        const folded = sourceName.toLowerCase();
        const id = libraryNames.get(folded) ?? sourceName;
        if (excluded.has(folded)) continue;
        const candidates = groups.get(id) ?? [];
        const alias = legacyPathSkillId(sourcePath);
        const duplicate = candidates.find(item => item.directory === directory);
        if (duplicate) {
          duplicate.aliases.add(alias);
          continue;
        }
        try {
          const copy = await readPackage(directory, {
            allowLinks: true, retain: name => name === metadataName, include: includePackageEntry,
          });
          const sidecar = copy.entries.find(entry => entry.name === metadataName);
          if (sidecar?.directory) throw error(`${metadataName} is reserved for skill metadata.`);
          const sourceMetadata = metadata(sidecar?.bytes);
          libraryNames.set(folded, id);
          groups.set(id, [...candidates, {
            id, directory, sourcePath, source, copy, sourceMetadata,
            aliases: new Set([alias, legacyPathSkillId(path.join(directory, "SKILL.md"))]),
          }]);
        } catch (problem) {
          warnings.push(`Could not import ${sourcePath}: ${problem.message}`);
        }
      }
    }
    return groups;
  }

  async function refreshLibrary(options = {}) {
    if (!object(options)) throw error("Supply skill library refresh options.");
    const { resolutions = {} } = options;
    if (!object(resolutions) || Object.entries(resolutions).some(([token, action]) =>
      !/^[a-f0-9]{64}$/.test(token) || !["keep", "replace"].includes(action)))
      throw error("Supply valid Keep or Replace decisions for skill conflicts.");
    return withLibraryLock(async root => {
      const state = await readState();
      const result = { imported: [], updated: [], unchanged: [], conflicts: [], warnings: [] };
      const excluded = new Set(state.excluded.map(id => id.toLowerCase()));
      const groups = await sourceCandidates(state.sources, root, excluded, result.warnings);
      const knownTokens = new Set();
      const notes = [];
      for (const [id, candidates] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
        let local;
        try {
          local = await readLocal(id, root);
        } catch (problem) {
          result.warnings.push(problem.message);
          continue;
        }
        const existing = state.imports[id];
        const before = local?.digest ?? null;
        let localMetadata = {};
        try {
          localMetadata = metadata(local?.entries.find(entry => entry.name === metadataName)?.bytes);
        } catch {
          // An edited sidecar remains part of the local conflict digest.
        }
        const planned = candidates.map((candidate, index) => {
          const { directory, copy, aliases, sourceMetadata } = candidate;
          const sameOrigin = existing?.directory === directory;
          const identity = hashRecord([id, directory]);
          if (sameOrigin) {
            for (const alias of localMetadata.legacyPaths ?? []) aliases.add(alias);
          }
          const version = hashRecord([copy.digest, [...aliases].sort()]);
          const reason = local
            ? !sameOrigin ? "The library already contains a skill with this ID from a different source or local author." :
              before !== existing.digest ? "The library copy has been edited." : null
            : index > 0 ? "More than one source contains a skill with this ID." : null;
          const token = reason ? hashRecord([identity, version, before, existing?.directory ?? null]) : null;
          if (token) knownTokens.add(token);
          return { candidate, sourceMetadata, identity, version, reason, token };
        });
        const replace = planned.filter(item => item.token && resolutions[item.token] === "replace");
        if (replace.length > 1) throw error(`Choose only one replacement for skill “${id}”.`, 409);
        notes.push({ planned, replace: replace[0], before, existing, id, localMetadata });
      }
      const stale = Object.keys(resolutions).filter(token => !knownTokens.has(token));
      if (stale.length) throw error("A skill conflict changed. Refresh the library again before making a decision.", 409);
      for (const { planned, replace, before, existing, id, localMetadata } of notes) {
        const selected = replace ?? planned.find(item => !item.token &&
          (before === null || state.kept[item.identity] !== item.candidate.copy.digest));
        let persisted = false;
        let current = before;
        let owner = existing?.directory ?? null;
        if (selected) {
          const { candidate, version, sourceMetadata } = selected;
          const { directory, source, copy, aliases } = candidate;
          if (before === null || replace || version !== existing?.version) {
            try {
              const latest = await readPackage(directory, {
                allowLinks: true, retain: () => true, include: includePackageEntry,
              });
              if (copy.digest !== latest.digest) throw error("The source package changed during refresh.", 409);
              const entries = withMetadata(latest.entries, {
                ...localMetadata,
                ...sourceMetadata,
                toolAccess: sourceMetadata.toolAccess ?? localMetadata.toolAccess ?? true,
                legacyPaths: [...aliases].sort(),
              });
              current = await publish(root, id, entries, before, { directory, label: source.label, version });
              owner = directory;
              result[before === null ? "imported" : "updated"].push(id);
            } catch (problem) {
              result.warnings.push(`Could not publish skill “${id}”: ${problem.message}`);
            }
          } else {
            result.unchanged.push(id);
          }
        }
        for (const { candidate, token, identity, version, reason } of planned) {
          if (candidate === selected?.candidate) continue;
          if (token && resolutions[token] === "keep") {
            state.kept[identity] = candidate.copy.digest;
            persisted = true;
            continue;
          }
          if (state.kept[identity] === candidate.copy.digest || (!reason && !replace)) continue;
          result.conflicts.push({
            id, source: candidate.source.id, sourcePath: candidate.sourcePath,
            token: hashRecord([identity, version, current, owner]),
            reason: reason ?? "Another source was selected for this skill ID.",
          });
        }
        if (persisted) {
          const latest = await readState();
          latest.kept = state.kept;
          await atomicJson(stateFile, latest);
        }
      }
      return result;
    });
  }

  async function createLibrarySkill(options) {
    if (!object(options)) throw error("Supply a skill to create.");
    const { id, description, instructions, toolAccess: useTools = false } = options;
    if (typeof id !== "string" || !sourceIdPattern.test(id) ||
        typeof description !== "string" || !description.trim() || /[\r\n]/.test(description) ||
        typeof instructions !== "string" || !instructions.trim() || typeof useTools !== "boolean") {
      throw error("Supply a lowercase skill ID, a one-line description, and skill instructions.");
    }
    return withLibraryLock(async root => {
      if ((await readdir(root)).some(name => name.toLowerCase() === id))
        throw error(`Skill “${id}” already exists.`, 409);
      const markdown = `---\nname: ${id}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trimEnd()}\n`;
      const entries = withMetadata([{ name: "SKILL.md", bytes: Buffer.from(markdown), bits: 0 }], { toolAccess: useTools });
      await publish(root, id, entries, null, null);
      return { id, description: description.trim(), toolAccess: useTools };
    });
  }

  return {
    withLibraryLock,
    hiddenWorkflowItems,
    librarySettings: () => withLibraryLock(settings),
    updateLibrarySettings,
    refreshLibrary,
    createLibrarySkill,
    libraryToolAccess: id => toolAccess(id),
  };
}

export const {
  withLibraryLock, librarySettings, updateLibrarySettings, refreshLibrary, createLibrarySkill, libraryToolAccess, hiddenWorkflowItems,
} = createSkillLibrary(fileURLToPath(new URL(".", import.meta.url)));
