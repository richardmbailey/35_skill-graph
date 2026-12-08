import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "skill-graph-definitions-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folders = ["public", "skills/review", "skills/interpret-research-results", "workflows"];
  await Promise.all(folders.map((folder) => mkdir(path.join(root, folder), { recursive: true })));
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  const files = ["skill-definitions.js", "workflows.js", "public/provider-config.js", "skills/review/SKILL.md", "skills/interpret-research-results/SKILL.md"];
  await Promise.all(files.map((file) => copyFile(new URL("../" + file, import.meta.url), path.join(root, file))));
  const [library, workflows] = await Promise.all(
    ["skill-definitions.js", "workflows.js"].map((file) => import(pathToFileURL(path.join(root, file)))),
  );
  return { root, ...library, ...workflows };
}

test("normalizes inline copies, native skills and control blocks without changing the supplied flow", async (t) => {
  const { root, legacyPathSkillId, libraryDefinitions, librarySkillBody, librarySkillPath, normalizeDefinition } = await fixture(t);
  await appendFile(await librarySkillPath("interpret-research-results"), "\nAdditional instructions in the current skill.\n");
  const definitions = await libraryDefinitions();
  const historical = JSON.parse(await readFile(new URL("../workflows/general-research.json", import.meta.url)));
  const oldInterpret = historical.flow.skills.find((skill) => skill.id === "interpret").system;
  assert.notEqual(oldInterpret, definitions["interpret-research-results"]);
  const custom = " \r\n---\nA custom skill.\n---\n\n";
  const flow = { definitions: { skills: [
    { id: "review", system: definitions.review },
    { id: "older-copy", system: oldInterpret },
    { id: "edited", system: custom, librarySkill: "review", prompt: "Step directions", requiredFiles: [{ path: "review.md" }] },
    { id: "native", system: "", skillPath: "/installed/example/SKILL.md" },
    { id: "message", kind: "prompt-message", system: "Ignored", prompt: "Message" },
  ], edges: [["review", "message", ""]] } };
  const before = structuredClone(flow);
  const [result, concurrent] = await Promise.all([normalizeDefinition(flow), normalizeDefinition(flow)]);
  assert.deepEqual(flow, before);
  assert.deepEqual(result, concurrent);
  const [review, older, edited, native, message] = result.definitions.skills;
  assert.deepEqual(review, { id: "review", librarySkill: "review" });
  assert.deepEqual(older, { id: "older-copy", librarySkill: "interpret-research-results" });
  const archived = await normalizeDefinition({ skills: [flow.definitions.skills[1]] }, { preserveHistoricalBodies: true });
  assert.notEqual(archived.skills[0].librarySkill, older.librarySkill);
  assert.equal(await librarySkillBody(archived.skills[0].librarySkill), oldInterpret);
  assert.deepEqual(edited, { id: "edited", librarySkill: edited.librarySkill, prompt: "Step directions", requiredFiles: [{ path: "review.md" }] });
  assert.deepEqual(native, { id: "native", librarySkill: legacyPathSkillId("/installed/example/SKILL.md"), usesTools: true });
  assert.deepEqual(message, { id: "message", kind: "prompt-message", prompt: "Message" });
  assert.equal(await librarySkillBody(edited.librarySkill), custom);
  assert.equal((await libraryDefinitions())[edited.librarySkill], custom);
  const migratedFile = await librarySkillPath(edited.librarySkill);
  assert.equal(path.dirname(path.dirname(migratedFile)), path.join(root, "skills"));
  await writeFile(migratedFile, "---\nname: changed\n---\n\nEdited on disk.\n");
  assert.equal(await librarySkillBody(edited.librarySkill), "Edited on disk.");
  const remigrated = (await normalizeDefinition(flow)).definitions.skills[2];
  assert.notEqual(remigrated.librarySkill, edited.librarySkill);
  assert.equal(await librarySkillBody(remigrated.librarySkill), custom);
});

test("maps a known workflow path to the local package and never reads the original path", async (t) => {
  const { librarySkillPath, normalizeDefinition } = await fixture(t);
  const skillPath = "/Users/richardbailey/GitHub/rb-skills/rb-diagnose/SKILL.md";
  const flow = await normalizeDefinition({ skills: [{ id: "diagnose", skillPath, librarySkill: "review" }] });
  assert.deepEqual(flow.skills, [{ id: "diagnose", librarySkill: "rb-diagnose", usesTools: true }]);
  await assert.rejects(librarySkillPath("rb-diagnose"), { status: 404, message: /Add it to the skill library/ });
});

test("an unknown historical path resolves only after importing its exact source", async (t) => {
  const { root, legacyPathSkillId, librarySkillPath, readWorkflow } = await fixture(t);
  const external = path.join(root, "outside", "review", "SKILL.md");
  await mkdir(path.dirname(external), { recursive: true });
  await writeFile(external, "External instructions that must not be copied by loading.");
  const original = JSON.stringify({ name: "Legacy", flow: { skills: [{ id: "review", skillPath: external, prompt: "Inspect the files." }], edges: [] }, revision: 1 });
  const file = path.join(root, "workflows", "legacy.json");
  await writeFile(file, original);
  const unresolved = await readWorkflow("legacy");
  const alias = legacyPathSkillId(external);
  assert.equal(unresolved.revision, 2);
  assert.deepEqual(unresolved.flow.skills, [{ id: "review", librarySkill: alias, usesTools: true, prompt: "Inspect the files." }]);
  assert.deepEqual(await readWorkflow("legacy"), unresolved);
  assert.deepEqual((await readdir(path.join(root, "skills"))).sort(), ["interpret-research-results", "review"]);
  await assert.rejects(librarySkillPath(alias), { status: 404, message: /Import the original installed skill/ });

  await writeFile(path.join(root, "skills", "review", ".skill-graph.json"), JSON.stringify({ legacyPaths: [legacyPathSkillId("/a/different/review/SKILL.md")] }));
  assert.deepEqual(await readWorkflow("legacy"), unresolved);

  const imported = path.join(root, "skills", "review-2");
  const duplicate = path.join(root, "skills", "review-3");
  for (const directory of [imported, duplicate]) {
    await mkdir(directory);
    await copyFile(external, path.join(directory, "SKILL.md"));
    await writeFile(path.join(directory, ".skill-graph.json"), JSON.stringify({ legacyPaths: [alias] }));
  }
  assert.deepEqual(await readWorkflow("legacy"), unresolved);
  await rm(duplicate, { recursive: true });
  const recovered = await readWorkflow("legacy");
  assert.equal(recovered.revision, 3);
  assert.deepEqual(recovered.flow.skills, [{ id: "review", librarySkill: "review-2", usesTools: true, prompt: "Inspect the files." }]);
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "workflows", "legacy", "2.json"), "utf8")), unresolved);
});

test("rejects missing, invalid and linked paths in the bundled library", async (t) => {
  const { root, libraryDefinitions, librarySkillPath } = await fixture(t);
  const source = await librarySkillPath("review");
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await symlink(source, path.join(outside, "SKILL.md"));
  await symlink(outside, path.join(root, "skills", "linked"));
  for (const slug of ["../outside", "..", ".", "outside", "linked", "review\n", undefined]) {
    await assert.rejects(librarySkillPath(slug), { status: 404 });
  }
  const legacyDirectory = path.join(root, "skills", "Team_Skill.v2");
  await mkdir(legacyDirectory);
  await copyFile(source, path.join(legacyDirectory, "SKILL.md"));
  assert.equal(await librarySkillPath("Team_Skill.v2"), path.join(legacyDirectory, "SKILL.md"));
  const definitions = await libraryDefinitions();
  assert.equal(definitions["Team_Skill.v2"], definitions.review);
});

test("rejects malformed definitions before writing any legacy skill files", async (t) => {
  const { root, normalizeDefinition } = await fixture(t);
  for (const skill of [null, [], "bad", { system: [] }]) {
    const skills = [{ system: "Valid text that would normally be migrated." }, skill];
    await assert.rejects(normalizeDefinition({ skills }), { status: 400 });
  }
  assert.deepEqual((await readdir(path.join(root, "skills"))).sort(), ["interpret-research-results", "review"]);
});

test("publishes one immutable migration revision and rejects concurrent stale workflow edits", async (t) => {
  const { root, librarySkillBody, readWorkflow, saveWorkflow } = await fixture(t);
  const body = await librarySkillBody("review");
  const flow = { skills: [{ id: "review", system: body, prompt: "Review this." }], edges: [] };
  const original = JSON.stringify({ name: "Legacy", flow, revision: 1, extra: "Retained" });
  const originalPath = path.join(root, "workflows", "legacy.json");
  await writeFile(originalPath, original);
  const [first, second] = await Promise.all([readWorkflow("legacy"), readWorkflow("legacy")]);
  assert.deepEqual(first, second);
  assert.equal(first.revision, 2);
  assert.equal(first.extra, "Retained");
  assert.deepEqual(first.flow.skills[0], { id: "review", librarySkill: "review", prompt: "Review this." });
  assert.equal(await readFile(originalPath, "utf8"), original);
  assert.deepEqual(await readdir(path.join(root, "workflows", "legacy")), ["2.json"]);

  const replies = await Promise.allSettled([
    saveWorkflow("First edit", flow, "legacy", first.revision),
    saveWorkflow("Second edit", flow, "legacy", first.revision),
  ]);
  assert.equal(replies.filter((reply) => reply.status === "fulfilled").length, 1);
  assert.equal(replies.find((reply) => reply.status === "rejected").reason.status, 409);
  const latest = await readWorkflow("legacy");
  assert.equal(latest.revision, 3);
  assert.deepEqual(latest.flow, first.flow);
  const fresh = await saveWorkflow("Save as", flow);
  assert.equal(fresh.revision, 1);
  assert.deepEqual((await readWorkflow(fresh.id)).flow, first.flow);
});

test("a reviewed stale canvas retains accepted routes for Save as while the newer revision survives", async (t) => {
  const { saveWorkflow, readWorkflow } = await fixture(t);
  const { persistReviewedWorkflow } = await import("../public/workflow-review-edits.js");
  const draft = { skills: ["review","fix","finish"].map(id => ({id})), edges: [["review","fix",""],["review","finish",""]] };
  const saved = await saveWorkflow("Original", draft);
  const newer = { ...draft, max: 40 };
  await saveWorkflow("Original", newer, saved.id, saved.revision);
  const edits = [{ type:"routeConditions", node:"review", value:[{to:"fix",when:"A fix is feasible"},{to:"finish",when:"Review is complete"}] }];
  const accepted = structuredClone(draft);
  accepted.edges[0][2] = edits[0].value[0].when;
  accepted.edges[1][2] = edits[0].value[1].when;
  const store = () => saveWorkflow("Original", accepted, saved.id, saved.revision);
  const rejected = structuredClone(draft);
  await assert.rejects(persistReviewedWorkflow(rejected, edits, () => Promise.reject(new Error("Unavailable"))), /Unavailable/);
  assert.deepEqual(rejected, draft);
  await assert.rejects(persistReviewedWorkflow(draft, edits, store), { category:"workflow-revision" });
  assert.deepEqual(draft, accepted);
  assert.deepEqual((await readWorkflow(saved.id)).flow, newer);
  const copy = await saveWorkflow("Reviewed copy", draft);
  assert.deepEqual((await readWorkflow(copy.id)).flow, accepted);
});
