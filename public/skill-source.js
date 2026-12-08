export function skillReference(librarySkill, toolAccess) {
  return { librarySkill, ...(toolAccess && { usesTools: true }) };
}

export function skillSourceQuery(skill, session) {
  if (session) return new URLSearchParams({ session, node: skill.id });
  if (skill.skillPath || typeof skill.system === "string") return null;
  if (skill.librarySkill) return new URLSearchParams({ librarySkill: skill.librarySkill });
  return null;
}
