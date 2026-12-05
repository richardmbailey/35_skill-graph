import http from "node:http";
import { localReply } from "./local-model.js";
import { apiBase } from "./public/provider-config.js";
import {
  advanceBoard,
  boardContext,
  readBoard,
  copiedNotices,
  finishCheck,
} from "./notice-board.js";
const runningSessions = new Set();
import {
  createSession,
  listSessions,
  sessionDirectory,
  saveTurn,
  downloadSession,
} from "./sessions.js";
import { spawn } from "node:child_process";
import {
  readFile,
  writeFile,
  mkdir,
  rename,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
const root = path.dirname(fileURLToPath(import.meta.url)),
  mem = path.join(root, "memory");
await mkdir(mem, { recursive: true });
const validId = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
function validAgent(a) {
  if (a?.provider !== undefined && !["codex", "local"].includes(a.provider))
    return false;
  if (a?.provider === "local") {
    try {
      apiBase(a.localAddress);
    } catch {
      return false;
    }
    if (a.localModel !== undefined && typeof a.localModel !== "string")
      return false;
  }
  return (
    a &&
    validId(a.id) &&
    typeof a.name === "string" &&
    Number.isInteger(a.limit) &&
    a.limit >= 500 &&
    a.limit <= 16000 &&
    (!a.model || /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(a.model))
  );
}
async function memory(id) {
  try {
    return await readFile(path.join(mem, id + ".md"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return "";
    throw e;
  }
}
const locks = new Map();
async function remember(id, entry, limit) {
  const prev = locks.get(id) || Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      let content = (await memory(id)) + "\n\n" + entry;
      if (content.length > limit) {
        const chunks = content.trim().split(/\n\n(?=### )/),
          recent = [];
        let length = 0;
        while (chunks.length && length + chunks.at(-1).length < limit * 0.7) {
          const part = chunks.pop();
          recent.unshift(part);
          length += part.length + 2;
        }
        if (!recent.length)
          recent.push(
            (chunks.pop() || "").slice(0, Math.floor(limit * 0.65)) + "…",
          );
        const notes = chunks.flatMap((p) =>
          p
            .replace(/^## Earlier memory\n/, "")
            .split("\n")
            .filter((s) => s && !s.startsWith("###"))
            .map((s) =>
              s
                .replace(/^- /, "")
                .split(/(?<=[.!?])\s/)[0]
                .slice(0, 120),
            ),
        );
        const budget = limit - recent.join("\n\n").length - 24;
        let summary = "";
        for (const note of notes.reverse()) {
          if (summary.length >= budget) break;
          summary =
            ("- " + note + "\n").slice(0, budget - summary.length) + summary;
        }
        content = "## Earlier memory\n" + summary + "\n" + recent.join("\n\n");
      }
      const dest = path.join(mem, id + ".md"),
        tmp = dest + "." + randomUUID();
      await writeFile(tmp, content.trim());
      await rename(tmp, dest);
    });
  locks.set(id, task);
  try {
    await task;
  } finally {
    if (locks.get(id) === task) locks.delete(id);
  }
}
async function talk(prompt, signal, agent, schema = "turn-schema.json") {
  if (agent.provider === "local")
    return localReply(agent, prompt, signal, schema);
  const model = agent.model;
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-arcade-"));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.env.CODEX_BIN || "codex",
        [
          "exec",
          "--ephemeral",
          "--output-schema",
          path.join(root, schema),
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "-c",
          "features.shell_tool=false",
          ...(model ? ["--model", model] : []),
          "-",
        ],
        { cwd: dir, stdio: ["pipe", "pipe", "pipe"], signal },
      );
      const chunks = [];
      let size = 0,
        errors = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) child.kill("SIGKILL");
        else chunks.push(chunk);
      });
      child.stderr.on("data", (d) => (errors = (errors + d).slice(-4000)));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(
          new Error(
            e.code === "ENOENT"
              ? "Install the Codex CLI and run codex login."
              : e.message,
          ),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (size > 16 * 1024 * 1024)
          reject(new Error("This turn exceeded the 16 MiB output limit."));
        else if (code === 0 && size) {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(
              new Error("Codex returned an unreadable structured response."),
            );
          }
        } else
          reject(
            new Error(
              /auth|login|401|sign in|access token/i.test(errors)
                ? "Codex authentication failed. Run codex login locally."
                : "Local Codex could not complete this turn. Check the CLI connection and retry.",
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function checkTeamBoard(dir, before, controller) {
  const agents = JSON.parse(
    await readFile(path.join(dir, "agents.json"), "utf8"),
  );
  const snapshot = boardContext(before);
  const actions = [];
  if (!before.turn || before.active.length || before.expiring.length) {
    // Collect every decision against the same snapshot before applying any.
    let next = 0;
    async function collect() {
      while (next < agents.length) {
        controller.signal.throwIfAborted();
        const index = next++;
        const agent = agents[index];
        const prompt = [
          "This is your internal board check. You may post, copy visible notices to private memory, or do nothing. Only announce information useful to the group. Do not repeat existing announcements. Do not use tools.",
          "Your name: " + agent.name,
          "Role instructions: " + agent.system,
          "Your task: " + agent.prompt,
          "Your memory:\n" + (await memory(agent.id)),
          snapshot,
        ].join("\n\n");
        const reply = await talk(
          prompt,
          controller.signal,
          agent,
          "board-check-schema.json",
        );
        if (
          typeof reply?.boardPost !== "string" ||
          !Array.isArray(reply.rememberNotices) ||
          !reply.rememberNotices.every(Number.isInteger)
        )
          throw Error("Invalid board decision from " + agent.name);
        actions[index] = { author: agent.name, reply };
      }
    }
    const workers = Array.from({ length: Math.min(4, agents.length) }, collect);
    try {
      await Promise.all(workers);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(workers);
      throw error;
    }
  }
  controller.signal.throwIfAborted();
  for (const [i, action] of actions.entries()) {
    const copies = copiedNotices(before, action.reply);
    if (copies.length)
      await remember(
        agents[i].id,
        copies
          .map((p) => "### Copied notice from " + p.author + "\n" + p.text)
          .join("\n\n"),
        agents[i].limit,
      );
  }
  const board = finishCheck(before, actions);
  const temp = path.join(dir, ".board-" + randomUUID());
  try {
    await writeFile(temp, JSON.stringify(board));
    await rename(temp, path.join(dir, "notice-board.json"));
  } finally {
    await rm(temp, { force: true });
  }
  return board;
}
const mime = {
  ".js": "text/javascript",
  ".html": "text/html",
  ".css": "text/css",
};
const server = http.createServer(async (req, res) => {
  const json = (code, data) => {
    res.writeHead(code, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(data));
  };
  try {
    const url = new URL(req.url, "http://localhost"),
      p = url.pathname;
    if (p.startsWith("/api/memory/") && req.method === "GET") {
      const id = p.slice(12);
      if (!validId(id)) return json(400, { error: "Invalid agent." });
      return json(200, { text: await memory(id) });
    }
    if (
      p.startsWith("/api/sessions/") &&
      p.endsWith("/board") &&
      req.method === "GET"
    )
      return json(
        200,
        await readBoard(await sessionDirectory(p.slice(14, -6))),
      );
    if (p === "/api/sessions" && req.method === "GET")
      return json(200, { sessions: await listSessions() });
    if (
      p.startsWith("/api/sessions/") &&
      p.endsWith(".zip") &&
      req.method === "GET"
    )
      return await downloadSession(p.slice(14, -4), res);
    if (
      ["/api/turn", "/api/sessions", "/api/board-check"].includes(p) &&
      req.method === "POST"
    ) {
      if (
        !req.headers["content-type"]?.startsWith("application/json") ||
        (req.headers.origin &&
          new URL(req.headers.origin).host !== req.headers.host &&
          new URL(req.headers.origin).host !== req.headers["x-forwarded-host"])
      )
        return json(403, { error: "Use the playground to start a turn." });
      let raw = "";
      for await (const part of req) {
        raw += part;
        if (raw.length > (p === "/api/sessions" ? 1024 * 1024 : 64000))
          return json(413, { error: "Turn is too large." });
      }
      const body = JSON.parse(raw || "{}");
      if (p === "/api/sessions") {
        const limit = body.boardLimit ?? 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          return json(400, {
            error: "Choose a board limit between 1 and 100.",
          });
        const agents = body.agents;
        if (
          agents !== undefined &&
          (!Array.isArray(agents) ||
            !agents.length ||
            !agents.every(validAgent) ||
            new Set(agents.map((a) => a.id)).size !== agents.length)
        )
          return json(400, { error: "Invalid session team." });
        const id = await createSession(limit, agents);
        return json(201, {
          id,
          board: await readBoard(await sessionDirectory(id)),
        });
      }
      const { from, to, session } = body;
      if (
        p === "/api/turn" &&
        (![from, to].every(validAgent) || from.id === to.id)
      )
        return json(400, { error: "Invalid agent configuration." });
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      const dir = await sessionDirectory(session ?? (await createSession()));
      if (runningSessions.has(dir))
        return json(409, {
          error: "A turn is already running in this session.",
        });
      runningSessions.add(dir);
      try {
        const before = await readBoard(dir);
        if (
          body.expectedTurn !== undefined &&
          body.expectedTurn !== before.turn
        )
          return json(409, {
            error: "The session advanced in another request.",
          });
        if (p === "/api/board-check") {
          if (before.checks === undefined)
            return json(400, {
              error: "This session has no board-check roster.",
            });
          if (before.lastCheckedTurn === before.turn)
            return json(200, { board: before });
          const board = await checkTeamBoard(dir, before, controller);
          return json(200, { board });
        }
        if (
          before.checks !== undefined &&
          before.lastCheckedTurn !== before.turn &&
          (!before.turn || before.active.length || before.expiring.length)
        )
          return json(409, { error: "Complete the team board check first." });
        const prompt = [
          "Send one message to your teammate. Provide requested deliverables in the files array, using relative filenames. Return actual contents for documents, source code or images. Use UTF-8 for text and SVG drawings, or base64 for real binary data. Keep the message separate from the deliverables. Return an empty files array for conversation alone. Do not use tools.",
          "Your name: " + from.name,
          "Role instructions: " + from.system,
          "Your task: " + from.prompt,
          "Creative approach (0 = precise, 100 = imaginative): " +
            from.creativity,
          boardContext(before),
          "Your memory:\n" + (await memory(from.id)),
          "Address your next message to " + to.name + ".",
        ].join("\n\n");
        const reply = await talk(prompt, controller.signal, from);
        controller.signal.throwIfAborted();
        const { board, copied } = advanceBoard(before, from.name, reply);
        const { entry, files } = await saveTurn(dir, from, to, reply, board);
        const memoryEntry =
          entry + (files.length ? "\nSaved files: " + files.join(", ") : "");
        await Promise.all([
          remember(
            from.id,
            [
              memoryEntry,
              ...copied.map(
                (post) =>
                  "### Copied notice from " + post.author + "\n" + post.text,
              ),
            ].join("\n\n"),
            from.limit,
          ),
          remember(to.id, memoryEntry, to.limit),
        ]);
        return json(200, {
          message: reply.message,
          files,
          session: path.basename(dir),
          board,
        });
      } finally {
        runningSessions.delete(dir);
      }
    }
    if (req.method !== "GET")
      return json(405, { error: "Unsupported method." });
    const dir = p.startsWith("/three/")
      ? path.join(root, "node_modules/three/build")
      : path.join(root, "public");
    const file = path.resolve(
      dir,
      "." +
        (p.startsWith("/three/") ? p.slice(6) : p === "/" ? "/index.html" : p),
    );
    if (!file.startsWith(dir + "/")) return json(403, {});
    const data = await readFile(file);
    res.writeHead(200, {
      "Content-Type": mime[path.extname(file)] || "application/octet-stream",
    });
    res.end(data);
  } catch (e) {
    if (!res.destroyed)
      json(e.code === "ENOENT" ? 404 : 500, {
        error: e.code === "ENOENT" ? "File not found." : e.message,
      });
  }
});
let port = process.env.PORT || 3000;
let args = process.argv.slice(2);
if (args.includes("--port")) port = args[args.indexOf("--port") + 1];
server.listen(Number(port), process.env.HOST || "127.0.0.1", () =>
  console.log("Agent Arcade listening on " + port),
);
