import assert from "node:assert/strict";
import { test } from "node:test";
import { skillReference, skillSourceQuery } from "../public/skill-source.js";

test("new skills store a shared reference without a copy of the instructions", () => {
  assert.deepEqual(skillReference("review"), { librarySkill: "review" });
  assert.deepEqual(skillReference("conduct-research", true), {
    librarySkill: "conduct-research",
    usesTools: true,
  });
});

test("the Skill tab requests the current source for local library references", () => {
  for (const reference of [
    { librarySkill: "review" },
    { librarySkill: "custom-skill" },
  ]) {
    const query = skillSourceQuery({ id: "node", ...reference });
    assert.deepEqual(Object.fromEntries(query), reference);
  }
});

test("the Skill tab addresses captured sources by run and node", () => {
  for (const reference of [
    { librarySkill: "review" },
    { skillPath: "/installed/review/SKILL.md" },
    { system: "Older inline instructions" },
  ]) {
    const query = skillSourceQuery({ id: "node", ...reference }, "saved-run");
    assert.deepEqual(Object.fromEntries(query), { session: "saved-run", node: "node" });
  }
});

test("an unmigrated edit never displays unrelated current library instructions", () => {
  assert.equal(skillSourceQuery({
    id: "node",
    librarySkill: "review",
    system: "Older inline instructions",
  }), null);
  assert.equal(skillSourceQuery({
    id: "node",
    librarySkill: "review",
    skillPath: "/installed/some skill/SKILL.md",
  }), null);
});
