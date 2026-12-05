import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { localReply } from "./local-model.js";
import { apiBase } from "./public/provider-config.js";
import {
  createSession,
  listSessions,
  sessionDirectory,
  readRun,
  saveStep,
  downloadSession,
} from "./sessions.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const busy = new Set();
const schema = "step-schema.json";
function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function validate(flow) {
  if (
    !flow ||
    !Array.isArray(flow.skills) ||
    !flow.skills.length ||
    !Array.isArray(flow.edges) ||
    !Number.isInteger(flow.max) ||
    flow.max < 1 ||
    flow.max > 200 ||
    typeof flow.goal !== "string" ||
    !flow.goal.trim()
  )
    throw invalid("Supply a run brief, entry skill and step limit.");
  const ids = new Set();
  for (const skill of flow.skills) {
    if (
      !skill ||
      typeof skill.id !== "string" ||
      !skill.id ||
      ids.has(skill.id) ||
      typeof skill.name !== "string" ||
      typeof skill.system !== "string" ||
      typeof skill.prompt !== "string"
    )
      throw invalid("Invalid skill definition.");
    ids.add(skill.id);
    if (skill.provider === "local") apiBase(skill.localAddress);
    else if (
      skill.provider !== "codex" ||
      (skill.model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(skill.model))
    )
      throw invalid("Invalid model provider or Codex model ID.");
  }
  if (
    !ids.has(flow.entry) ||
    flow.edges.some(
      (edge) =>
        !Array.isArray(edge) ||
        !ids.has(edge[0]) ||
        !ids.has(edge[1]) ||
        typeof edge[2] !== "string",
    )
  )
    throw invalid("A route or entry points to a missing skill.");
}
async function codexStep(dir, thread, skill, prompt, signal) {
  const scratch = await mkdtemp(path.join(tmpdir(), "skill-arcade-"));
  const output = path.join(scratch, "reply.json");
  try {
    const args = [
      "exec",
      "--sandbox",
      "read-only",
      ...(thread ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      "-c",
      "features.shell_tool=false",
      "--output-schema",
      path.join(root, schema),
      "--output-last-message",
      output,
      ...(skill.model ? ["-m", skill.model] : []),
      ...(thread ? [thread] : []),
      "-",
    ];
    const child = spawn(process.env.CODEX_BIN || "codex", args, {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      signal,
    });
    let events = "",
      error = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
      child.stdout.on("data", (chunk) => {
        events += chunk;
        let i;
        while ((i = events.indexOf("\n")) >= 0) {
          const line = events.slice(0, i);
          events = events.slice(i + 1);
          try {
            const event = JSON.parse(line);
            if (event.type === "thread.started") thread = event.thread_id;
          } catch {}
        }
      });
      child.stderr.on("data", (d) => (error = (error + d).slice(-4000)));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else
          reject(
            Error(
              /auth|sign in|login|401|access token/i.test(error)
                ? "Codex needs a fresh sign-in. Run codex login."
                : "Codex could not complete this skill. Check the CLI connection and model settings.",
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
    if (!thread) throw Error("Codex did not return a session ID.");
    return { thread, reply: JSON.parse(await readFile(output, "utf8")) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
async function step(dir, expected, signal) {
  const { flow, history } = await readRun(dir);
  if (expected !== history.length)
    throw invalid("The run has already advanced.", 409);
  const last = history.at(-1);
  const cursor = last ? last.next : flow.entry;
  if (!cursor) throw invalid("The run is finished.", 409);
  const skill = flow.skills.find((s) => s.id === cursor);
  const routes = flow.edges
    .filter((e) => e[0] === cursor)
    .map(([, id, when]) => ({
      id,
      name: flow.skills.find((s) => s.id === id).name,
      when,
    }));
  const latest = new Map();
  for (const prior of history) {
    for (const file of prior.files)
      latest.set(file, {
        step: prior.number,
        text: prior.textFiles.includes(file),
      });
  }
  const artifacts = await Promise.all(
    [...latest].map(async ([file, version]) => {
      const content = version.text
        ? await readFile(
            path.join(
              dir,
              "step-" + String(version.step).padStart(5, "0"),
              "files",
              file,
            ),
            "utf8",
          )
        : undefined;
      return { path: file, content };
    }),
  );
  const prompt = [
    "Apply only the current skill to the shared coding session. Return its result in message, and the full contents of new or changed artifacts in files. If branching, choose exactly one allowed destination ID in nextSkill. At a terminal node return an empty nextSkill. Do not use tools.",
    "Run brief: " + flow.goal,
    "Skill: " + skill.name,
    "Skill instructions:\n" + skill.system,
    "Step directions: " + skill.prompt,
    "Creative approach (0 precise to 100 imaginative): " + skill.creativity,
    "Allowed routes: " + JSON.stringify(routes),
    "Prior steps: " +
      JSON.stringify(
        history.map((s) => ({ skill: s.name, result: s.message })),
      ),
    "Latest session files: " + JSON.stringify(artifacts),
  ].join("\n\n");
  let thread = last?.thread ?? null,
    reply;
  if (skill.provider === "local")
    reply = await localReply(skill, prompt, signal, schema);
  else
    ({ reply, thread } = await codexStep(dir, thread, skill, prompt, signal));
  signal.throwIfAborted();
  if (
    typeof reply?.message !== "string" ||
    !reply.message.trim() ||
    !Array.isArray(reply.files)
  )
    throw Error("The skill returned an incomplete result.");
  let next = null;
  if (routes.length === 1) next = routes[0].id;
  if (routes.length > 1) {
    if (!routes.some((r) => r.id === reply.nextSkill))
      throw Error("The skill did not select a valid outgoing route.");
    next = reply.nextSkill;
  }
  const number = history.length + 1;
  const limited = Boolean(next && number >= flow.max);
  return saveStep(
    dir,
    {
      number,
      skill: cursor,
      name: skill.name,
      message: reply.message,
      next: limited ? null : next,
      limited,
      thread,
    },
    reply,
  );
}
const server = http.createServer(async (req, res) => {
  const json = (code, data) => {
    res.writeHead(code, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(data));
  };
  try {
    const p = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && p === "/api/skills") {
      const definitions = Object.create(null);
      for (const entry of await readdir(path.join(root, "skills"), {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        let md;
        try {
          md = await readFile(
            path.join(root, "skills", slug, "SKILL.md"),
            "utf8",
          );
        } catch (error) {
          if (error.code === "ENOENT") continue;
          throw error;
        }
        definitions[slug] = md
          .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
          .trim();
      }
      return json(200, definitions);
    }
    if (req.method === "GET" && p === "/api/sessions")
      return json(200, { sessions: await listSessions() });
    if (
      req.method === "GET" &&
      p.startsWith("/api/sessions/") &&
      p.endsWith(".zip")
    )
      return await downloadSession(p.slice(14, -4), res);
    if (req.method === "POST" && ["/api/sessions", "/api/step"].includes(p)) {
      if (
        !req.headers["content-type"]?.startsWith("application/json") ||
        (req.headers.origin &&
          ![req.headers.host, req.headers["x-forwarded-host"]].includes(
            new URL(req.headers.origin).host,
          ))
      )
        throw invalid("Use the flow studio to run skills.", 403);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw invalid("Workflow too large.", 413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (p === "/api/sessions") {
        validate(body);
        return json(201, { id: await createSession(body) });
      }
      const dir = await sessionDirectory(body.session);
      if (busy.has(dir)) throw invalid("A skill is already running.", 409);
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      busy.add(dir);
      try {
        return json(200, await step(dir, body.expectedStep, controller.signal));
      } finally {
        busy.delete(dir);
      }
    }
    if (req.method !== "GET") throw invalid("Unsupported method.", 405);
    const base = p.startsWith("/three/")
      ? path.join(root, "node_modules/three/build")
      : path.join(root, "public");
    const file = path.resolve(
      base,
      "." +
        (p.startsWith("/three/") ? p.slice(6) : p === "/" ? "/index.html" : p),
    );
    if (!file.startsWith(base + "/")) throw invalid("Unknown file.", 404);
    const data = await readFile(file);
    res.writeHead(200, {
      "Content-Type":
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[
          path.extname(file)
        ] || "application/octet-stream",
    });
    res.end(data);
  } catch (error) {
    if (!res.destroyed)
      json(error.status || (error.code === "ENOENT" ? 404 : 500), {
        error: error.message,
      });
  }
});
server.listen(
  Number(process.env.PORT || 3001),
  process.env.HOST || "127.0.0.1",
  () => console.log("Skill Arcade listening on " + (process.env.PORT || 3001)),
);
