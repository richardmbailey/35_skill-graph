import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { canvasBoards } from "./public/message-board.js";
import { readBoardNote } from "./parallel-trials.js";

const stepName = number => "step-" + String(number).padStart(5, "0");

export async function boardPosts(dir, history, board) {
  const posts = [];
  for (const step of history.filter(step => board.skills.includes(step.skill))) {
    const note = "board-posts/" + board.id + ".md";
    const sources = [[step.name, note]];
    for (const worker of step.trials ?? []) {
      const prefix = "trials/" + stepName(step.number) + "/" + worker.id + "/";
      const author = step.name + " / " + worker.id + (worker.status === "failed" ? " (failed trial)" : "");
      sources.push([author, prefix + note]);
      // Preserve notes when viewing a board from before boards were explicit.
      if (!step.files.includes(prefix + note)) sources.push([author, prefix + "board-note.md"]);
    }
    for (const [author,file] of sources) {
      if (!step.textFiles.includes(file)) continue;
      const text = await readFile(path.join(dir,stepName(step.number),"files",file),"utf8");
      if (text.trim()) posts.push({step:step.number,author,text});
    }
  }
  return posts;
}

export async function boardContexts(dir, history, boards, skill) {
  if (!boards) return undefined;
  return Promise.all(boards.filter(board => board.skills.includes(skill)).map(async board => {
    const posts = await boardPosts(dir, history, board);
    const context = posts.map(post => `Step ${post.step} · ${post.author}\n${post.text}`).join("\n\n");
    return {id:board.id, name:board.name, context: context.length > 24000 ? "Older text omitted.\n" + context.slice(-24000) : context || "No earlier posts."};
  }));
}

export async function liveBoardPosts(dir, history, board, flow) {
  const next = history.length ? history.at(-1).next : flow.entry;
  const posts = await boardPosts(dir,history,board);
  if (!board.skills.includes(next)) return posts;
  const number = history.length + 1;
  const batch = path.join(dir,"trials",stepName(number));
  const workers = await readdir(batch,{withFileTypes:true}).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const worker of workers.filter(item => item.isDirectory())) {
    const workspace = path.join(batch,worker.name,"workspace");
    const note = flow.boards ? "board-post-" + board.id + ".md" : "board-note.md";
    const text = await readBoardNote(path.join(workspace,note)).catch(() => "");
    if (text.trim()) posts.push({step:number,author:worker.name,text});
  }
  return posts;
}

// Archived plans predate canvas membership. A paused private batch can already
// have a plan and worker workspaces without a completed trial step.
export async function archivedCanvasBoards(dir, flow, history) {
  const boards = canvasBoards(flow, history);
  if (flow.boards || !boards.length) return boards;
  const next = history.length ? history.at(-1).next : flow.entry;
  const pending = boards.find(board => board.skills.includes(next));
  if (!pending) return boards;
  const file = "research/trial-plan.json";
  const design = history.findLast(step => step.textFiles.includes(file));
  if (!design) return boards;
  const content = await readFile(path.join(dir, stepName(design.number), "files", file), "utf8");
  try {
    return JSON.parse(content)?.shareFindings === false ? boards.filter(board => board !== pending) : boards;
  } catch (error) {
    if (error instanceof SyntaxError) return boards;
    throw error;
  }
}
