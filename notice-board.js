import { readFile, readdir, rename } from "node:fs/promises";
import path from "node:path";

export function emptyBoard(limit = 20, turn = 0) {
  return { limit, turn, active: [], expiring: [] };
}

export async function readBoard(dir) {
  // The turn directory is the commit point. Finish a pending board update if
  // the server stopped between committing the turn and replacing the board.
  const turns = (await readdir(dir))
    .filter((name) => /^turn-\d+$/.test(name))
    .sort();
  const file = path.join(dir, "notice-board.json");
  if (turns.length) {
    try {
      await rename(path.join(dir, turns.at(-1), ".next-board.json"), file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return emptyBoard(20, turns.length);
  }
}

export function boardContext(board) {
  const format = (post) =>
    JSON.stringify({ id: post.id, author: post.author, text: post.text });
  return [
    "Public notice board. All agents see this session's board at the start of their turns.",
    "Use boardPost for one optional announcement (up to 280 characters), or return an empty string. To copy visible notices into your own memory, include their numeric IDs in rememberNotices. Otherwise use an empty array.",
    "Active notices (" + board.active.length + "/" + board.limit + ")",
    ...board.active.map(format),
    "Expiring notices. Copy any you need to memory before deletion.",
    ...board.expiring.map(
      (post) =>
        format(post) +
        " — deleted after " +
        (post.expires - (board.checks ?? board.turn)) +
        (board.checks === undefined
          ? " more completed session turn(s)."
          : " more whole-team board check(s)."),
    ),
  ].join("\n");
}

export function copiedNotices(board, reply) {
  const ids = new Set(reply.rememberNotices ?? []);
  return [...board.active, ...board.expiring].filter((post) =>
    ids.has(post.id),
  );
}

function applyPosts(board, actions, clock) {
  const active = [...board.active];
  const expiring = board.expiring.filter((post) => post.expires > clock);
  let nextId = board.nextId ?? board.turn;
  for (const { author, reply } of actions) {
    const text = Array.from((reply.boardPost ?? "").trim())
      .slice(0, 280)
      .join("");
    if (text) active.push({ id: nextId++, author: author.slice(0, 100), text });
  }
  while (active.length > board.limit)
    expiring.push({ ...active.shift(), expires: clock + 2 });
  return {
    ...board,
    active,
    expiring,
    ...(board.checks === undefined ? {} : { nextId }),
  };
}

export function advanceBoard(before, author, reply) {
  const board = { ...before, turn: before.turn + 1 };
  return {
    board: applyPosts(board, [{ author, reply }], board.checks ?? board.turn),
    copied: copiedNotices(before, reply),
  };
}

export function finishCheck(before, actions) {
  const checks = before.checks + 1;
  return applyPosts(
    { ...before, checks, lastCheckedTurn: before.turn },
    actions,
    checks,
  );
}
