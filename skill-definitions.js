import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isControlBlock } from "./public/provider-config.js";

const root = fileURLToPath(new URL("./skills", import.meta.url));
const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

// These are exact bodies of previously bundled skills still embedded in older workflows.
const earlierBodies = new Map([
  ["bfe0677e6a0fef34136e46875a233ccc9fd26ffa7ab41c4046d7d439f9d0b20f", "review"],
  ["5dd247b687db914ef95961ab7b40c5fb24dbb6e46afed9f5877b2904f03dc387", "interpret-research-results"],
  ["1b7b129815c8f0858c0f3343a028f6c1562d96ed5fd15bfaa4b537b3162f86e7", "challenge-research-results"],
]);

// These are the exact locations recorded by workflows shipped before local packages.
const previousLocations = new Map([
  ...[
    "rb-architecture-review", "rb-build-test-suite", "rb-create-implementation-plan",
    "rb-create-prd", "rb-diagnose", "rb-end-session", "rb-execute-plan",
    "rb-implement-with-tests", "rb-research-question-gate", "rb-review-pr-or-diff",
  ].map((id) => [`/Users/richardbailey/GitHub/rb-skills/${id}/SKILL.md`, id]),
  ["/Users/richardbailey/.codex/skills/rb-diagnose/SKILL.md", "rb-diagnose"],
  ["/Users/richardbailey/GitHub/35_skill-graph/.agents/skills/conduct-research/SKILL.md", "conduct-research"],
]);
const legacyPathPattern = /^legacy-path-([a-z0-9-]{1,48})-[a-f0-9]{40}$/;

export function isUnresolvedLegacySkillId(id) {
  return typeof id === "string" && legacyPathPattern.test(id);
}

export function legacyPathSkillId(file) {
  const directory = file.split(/[\\/]/).at(-2) ?? "";
  const name = directory.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 40);
  return `legacy-path-${name || "skill"}-${hash}`;
}

function missingSkill(slug) {
  const unresolved = typeof slug === "string" && legacyPathPattern.exec(slug);
  const message = unresolved
    ? `This workflow’s previous “${unresolved[1]}” skill needs a local package. Import the original installed skill in Skill library settings, or import a replacement and select it on this block.`
    : `Library skill “${String(slug)}” is unavailable. Add it to the skill library in settings, or select a replacement on this block.`;
  return Object.assign(new Error(message), { status: 404 });
}

export function validLibraryId(slug) {
  return typeof slug === "string" && slug.length > 0 && Buffer.byteLength(slug) <= 255 &&
    slug !== "." && slug !== ".." && !/[/\\\x00-\x1f\x7f]/.test(slug);
}

export async function librarySkillPath(slug) {
  if (!validLibraryId(slug) || isUnresolvedLegacySkillId(slug)) throw missingSkill(slug);
  const directory = path.join(root, slug);
  const file = path.join(directory, "SKILL.md");
  try {
    if ((await lstat(directory)).isDirectory() && (await lstat(file)).isFile()) return file;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  throw missingSkill(slug);
}

function migratedHeader(slug) {
  return `---\nname: ${slug}\ndescription: Instructions migrated from a saved workflow block.\n---\n\n`;
}

function sourceBody(slug, markdown) {
  const header = migratedHeader(slug);
  if (markdown.startsWith(header)) return markdown.slice(header.length);
  return markdown.replace(frontmatter, "").trim();
}

export async function librarySkillBody(slug) {
  return sourceBody(slug, await readFile(await librarySkillPath(slug), "utf8"));
}

export async function libraryDefinitions() {
  const entries = await readdir(root, { withFileTypes: true });
  const definitions = Object.create(null);
  for (const entry of entries) {
    if (!entry.isDirectory() || !validLibraryId(entry.name)) continue;
    try {
      definitions[entry.name] = await librarySkillBody(entry.name);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return definitions;
}

async function importedPathAliases() {
  const aliases = new Map();
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !validLibraryId(entry.name)) continue;
    try {
      const file = path.join(path.dirname(await librarySkillPath(entry.name)), ".skill-graph.json");
      if (!(await lstat(file)).isFile()) continue;
      const metadata = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(metadata?.legacyPaths)) continue;
      for (const alias of new Set(metadata.legacyPaths)) {
        if (!isUnresolvedLegacySkillId(alias)) continue;
        // Two candidates for the same former source require an explicit choice.
        aliases.set(alias, aliases.has(alias) ? null : entry.name);
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code) && error.status !== 404 && !(error instanceof SyntaxError)) throw error;
    }
  }
  return aliases;
}

async function saveLegacyBody(hash, body) {
  for (let attempt = 0; ; attempt++) {
    // Keep the path stable when the same instructions are copied into several workflows.
    const suffix = attempt ? `-${attempt}` : "";
    const slug = "legacy-" + hash.slice(0, 57 - suffix.length) + suffix;
    const directory = path.join(root, slug);
    try {
      await mkdir(directory, { recursive: true });
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    if (!(await lstat(directory)).isDirectory()) continue;
    const file = path.join(directory, "SKILL.md");
    const draft = path.join(root, `.${randomUUID()}.tmp`);
    const markdown = migratedHeader(slug) + body;
    try {
      await writeFile(draft, markdown, { flag: "wx" });
      await link(draft, file);
      return slug;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A user may have edited a previously generated file. Keep both versions.
      if ((await lstat(file)).isFile() && (await readFile(file, "utf8")) === markdown) return slug;
    } finally {
      await rm(draft, { force: true });
    }
  }
}

export async function normalizeDefinition(flow, { preserveHistoricalBodies = false } = {}) {
  const result = structuredClone(flow);
  const skills = Array.isArray(result?.skills) ? result.skills : result?.definitions?.skills;
  if (!Array.isArray(skills) || skills.some((skill) =>
    !skill || typeof skill !== "object" || Array.isArray(skill) ||
    (Object.hasOwn(skill, "system") && typeof skill.system !== "string") ||
    (Object.hasOwn(skill, "skillPath") && (typeof skill.skillPath !== "string" || !skill.skillPath))
  )) throw Object.assign(new Error("Supply valid workflow skill definitions and text for any legacy instructions."), { status: 400 });
  let catalog;
  let aliases;
  for (const skill of skills) {
    const { system, librarySkill, skillPath } = skill;
    delete skill.system;
    delete skill.skillPath;
    if (isControlBlock(skill)) {
      delete skill.librarySkill;
      delete skill.usesTools;
      continue;
    }
    if (skillPath || isUnresolvedLegacySkillId(librarySkill)) {
      const id = skillPath ? previousLocations.get(skillPath) ?? legacyPathSkillId(skillPath) : librarySkill;
      if (isUnresolvedLegacySkillId(id)) {
        aliases ??= await importedPathAliases();
        skill.librarySkill = aliases.get(id) ?? id;
      } else {
        skill.librarySkill = id;
      }
      skill.usesTools = true;
      continue;
    }
    if (typeof system !== "string") continue;
    catalog ??= await libraryDefinitions();
    const hash = createHash("sha256").update(system).digest("hex");
    const earlier = earlierBodies.get(hash);
    const matches = Object.keys(catalog).filter((slug) => catalog[slug] === system);
    const knownEarlierBody = !preserveHistoricalBodies && earlier && Object.hasOwn(catalog, earlier);
    if (matches.includes(librarySkill) || (knownEarlierBody && librarySkill === earlier)) {
      continue;
    }
    if (!librarySkill && knownEarlierBody) {
      skill.librarySkill = earlier;
    } else if (!librarySkill && matches.length === 1) {
      skill.librarySkill = matches[0];
    } else {
      skill.librarySkill = await saveLegacyBody(hash, system);
      catalog[skill.librarySkill] = system;
    }
  }
  return result;
}

export function hasLegacyDefinitions(flow) {
  const skills = flow?.skills ?? flow?.definitions?.skills;
  return Array.isArray(skills) && skills.some((skill) => skill &&
    (Object.hasOwn(skill, "system") || Object.hasOwn(skill, "skillPath") || isUnresolvedLegacySkillId(skill.librarySkill)));
}
