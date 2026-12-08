export const boardIdPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;

export function canvasBoards(flow, history = []) {
  if (Array.isArray(flow.boards)) return flow.boards;
  // Before explicit boards, each parallel skill had its own independent board.
  return flow.skills.filter(skill => skill.parallelTrials).flatMap((skill, i) => {
    const batch = history.find(step => step.skill === skill.id && step.trials);
    if (batch && !batch.files.some(file => file.endsWith("/board-note.md"))) return [];
    let id = "research-board-" + (i + 1);
    while (flow.skills.some(node => node.id === id)) id += "-b";
    return [{id, name: "Message board", x: (skill.x || 0) - 0.12, y: (skill.y || 0) + 0.17, skills: [skill.id]}];
  });
}

export function validBoards(boards, skills) {
  if (boards === undefined) return true;
  if (!Array.isArray(boards) || boards.length > 100) return false;
  if (skills.some(s => !s || typeof s !== "object")) return false;
  const ids = new Set(["initial-prompt", ...skills.map(s => s.id)]);
  const eligible = new Set(skills.filter(s => !s.kind).map(s => s.id));
  for (const board of boards) {
    if (!board || typeof board.id !== "string" || !boardIdPattern.test(board.id) || ids.has(board.id) ||
        typeof board.name !== "string" || !board.name.trim() || board.name.length > 100 ||
        !Number.isFinite(board.x) || !Number.isFinite(board.y) || !Array.isArray(board.skills) ||
        new Set(board.skills).size !== board.skills.length || board.skills.some(id => !eligible.has(id))) return false;
    ids.add(board.id);
  }
  return true;
}
