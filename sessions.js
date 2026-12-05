import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import yazl from "yazl";
import { emptyBoard, readBoard } from "./notice-board.js";

const root = fileURLToPath(new URL("./sessions/", import.meta.url));
const sessionPattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z_[a-f0-9-]{36}$/;
const heading = "# Agent Arcade conversation\n";
const busy = new Set();

export async function createSession(boardLimit = 20, agents) {
  await mkdir(root, { recursive: true });
  const id = new Date().toISOString().replaceAll(":", "-") + "_" + randomUUID();
  const dir = path.join(root, id);
  await mkdir(dir);
  await writeFile(path.join(dir, "conversation.md"), heading);
  const board = emptyBoard(boardLimit);
  if (agents) {
    await writeFile(path.join(dir, "agents.json"), JSON.stringify(agents));
    Object.assign(board, { checks: 0, lastCheckedTurn: -1, nextId: 1 });
  }
  await writeFile(path.join(dir, "notice-board.json"), JSON.stringify(board));
  return id;
}

export async function listSessions() {
  await mkdir(root, { recursive: true });
  return (await readdir(root))
    .filter((id) => sessionPattern.test(id))
    .sort()
    .reverse();
}

export async function sessionDirectory(id) {
  if (typeof id !== "string" || !sessionPattern.test(id))
    throw new Error("Invalid session ID.");
  const dir = path.join(root, id);
  if (!(await stat(dir)).isDirectory())
    throw new Error("Session folder is missing.");
  return dir;
}

function artifactPath(name) {
  if (
    typeof name !== "string" ||
    !name.length ||
    name.length > 400 ||
    name
      .split("/")
      .some(
        (s) =>
          !s ||
          s === "." ||
          s === ".." ||
          s.length > 140 ||
          /[\\:*?"<>|\x00-\x1f]/.test(s),
      )
  ) {
    throw new Error("Codex returned an invalid artifact filename.");
  }
  return name;
}

export async function saveTurn(dir, from, to, reply, board) {
  if (
    !reply ||
    typeof reply.message !== "string" ||
    !reply.message.trim() ||
    !Array.isArray(reply.files)
  ) {
    throw new Error("Codex returned an incomplete turn.");
  }
  if (busy.has(dir))
    throw new Error("Another turn is being saved in this session.");
  busy.add(dir);
  let staging, transcriptTemp;
  try {
    staging = await mkdtemp(path.join(dir, ".pending-"));
    const folders = (await readdir(dir))
      .filter((s) => /^turn-\d+$/.test(s))
      .sort();
    const name = "turn-" + String(folders.length + 1).padStart(5, "0");
    const files = [];
    for (const file of reply.files) {
      const relative = artifactPath(file.path);
      if (
        typeof file.content !== "string" ||
        !["base64", "utf8"].includes(file.encoding)
      )
        throw new Error("Invalid artifact content.");
      const bytes = Buffer.from(file.content, file.encoding);
      if (
        file.encoding === "base64" &&
        bytes.toString("base64") !== file.content.replace(/\s/g, "")
      )
        throw new Error("Incomplete binary artifact.");
      const target = path.join(staging, "files", relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
      files.push(relative);
    }
    const entry =
      "### " +
      new Date().toISOString() +
      " · " +
      from.name +
      " → " +
      to.name +
      "\n" +
      reply.message;
    const section =
      entry +
      (files.length
        ? "\n\nFiles\n" +
          files
            .map(
              (f) =>
                "- [" +
                f.replace(/[\[\]\\]/g, "\\$&") +
                "](" +
                name +
                "/files/" +
                f
                  .split("/")
                  .map(encodeURIComponent)
                  .join("/")
                  .replaceAll("(", "%28")
                  .replaceAll(")", "%29") +
                ")",
            )
            .join("\n")
        : "") +
      "\n";
    await writeFile(path.join(staging, "message.md"), section);
    await writeFile(
      path.join(staging, ".next-board.json"),
      JSON.stringify(board),
    );
    // Rebuild from committed turns so a previous interrupted index update recovers.
    const history = await Promise.all(
      folders.map((f) => readFile(path.join(dir, f, "message.md"), "utf8")),
    );
    transcriptTemp = path.join(dir, ".transcript-" + randomUUID());
    await writeFile(transcriptTemp, [heading, ...history, section].join("\n"));
    await rename(staging, path.join(dir, name));
    await readBoard(dir);
    await rename(transcriptTemp, path.join(dir, "conversation.md"));
    return { entry, files };
  } finally {
    busy.delete(dir);
    if (staging) await rm(staging, { recursive: true, force: true });
    if (transcriptTemp) await rm(transcriptTemp, { force: true });
  }
}

export async function downloadSession(id, res) {
  const dir = await sessionDirectory(id);
  const board = await readBoard(dir);
  const folders = (await readdir(dir))
    .filter((s) => /^turn-\d+$/.test(s) && Number(s.slice(5)) <= board.turn)
    .sort();
  const zip = new yazl.ZipFile();
  const sections = [heading];
  async function addTree(relative) {
    for (const item of await readdir(path.join(dir, relative), {
      withFileTypes: true,
    })) {
      if (item.name === ".next-board.json" && /^turn-\d+$/.test(relative))
        continue;
      const file = relative + "/" + item.name;
      if (item.isDirectory()) await addTree(file);
      if (item.isFile()) zip.addFile(path.join(dir, file), id + "/" + file);
    }
  }
  for (const folder of folders) {
    await addTree(folder);
    sections.push(await readFile(path.join(dir, folder, "message.md"), "utf8"));
  }
  zip.addBuffer(
    Buffer.from(JSON.stringify(board, null, 2)),
    id + "/notice-board.json",
  );
  zip.addBuffer(Buffer.from(sections.join("\n")), id + "/conversation.md");
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": 'attachment; filename="' + id + '.zip"',
    "Cache-Control": "no-store",
  });
  zip.on("error", (error) => res.destroy(error));
  zip.outputStream.pipe(res);
  zip.end();
}
